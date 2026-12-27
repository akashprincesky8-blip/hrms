import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Punch-pipeline audit fixes, end to end against a real PostgreSQL:
 *  - Security H1: the kiosk never receives face templates; the server
 *    identifies the face (client similarity ignored), a server-issued
 *    single-use punch code is mandatory, a replayed stored vector is refused,
 *    a geofenced device must send a fresh position, and bursts are limited,
 *    audited and reported;
 *  - presence: without a verifier allowlist a manager verifies only their team;
 *  - G6: no punch-in on a disciplinary suspension day (app and machine);
 *  - Workforce H1: a forgotten day-shift checkout is not closed the next day,
 *    and today's check-in still works;
 *  - M10: approved half-day leave keeps HALF_DAY and counts no late arrival;
 *  - L2: checkout never deletes HR-approved overtime;
 *  - D1: a serialization failure is retried;
 *  - M4 / L5 / M3: machine ingest uses employee-aware holidays, caches day
 *    resolution, and never re-pays comp-off minutes;
 *  - UI gap 2: the legacy device-health cron runs the scheduler job.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "EMPLOYEE",
  sub: "u",
  employeeId: "e",
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
const sessionFor = () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Employee", tokenVersion: 0 });
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => sessionFor(),
  signSession: async () => "test-token",
  SESSION_COOKIE: "nupurhrms_session",
  TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => sessionFor(),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as kioskInfo, POST as kioskPunch } from "../src/app/api/punch/route";
import { GET as kioskRoster } from "../src/app/api/punch/roster/route";
import { POST as phoneCheckIn } from "../src/app/api/attendance/check-in/route";
import { POST as phoneCheckOut } from "../src/app/api/attendance/check-out/route";
import { POST as healthCheck } from "../src/app/api/devices/health/check/route";
import { issuePunchSlip, verifyPresence } from "../src/lib/presence";
import { DEFAULT_BIOMETRIC_POLICY } from "../src/lib/biometrics";
import { DayCache, ingestMachinePunches, syncOvertime } from "../src/lib/punch-log";
import { getCompanySettings } from "../src/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";

const DEVICE_KEY = "pdev_gate1_testkey_for_punch_audit";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const vec = (seed: number) => Array.from({ length: 128 }, (_, i) => Math.sin(seed + i) / 10);
const close = (seed: number) => vec(seed).map((v, i) => v + Math.sin(i * 3) * 0.002);
/** A face nobody enrolled (pseudo-random, far from every vec()). */
const stranger = (k: number) => Array.from({ length: 128 }, (_, i) => (((i * 7919 + k * 104729) % 200) - 100) / 1000);
const TZ = "Asia/Kolkata";
const at = (date: string, time: string) => zonedDateTimeToUtc(date, time, TZ)!;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const req = (method: string, path: string, data?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const device = { "x-device-key": DEVICE_KEY };
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);

const scan = (descriptor: number[], extra: Record<string, unknown> = {}) => ({ action: "identify", descriptor, quality: 90, capturedAt: new Date().toISOString(), ...extra });
const evidence = (descriptor: number[], extra: Record<string, unknown> = {}) => ({
  method: "FACE", descriptor, quality: 90, capturedAt: new Date().toISOString(), stationId: "GATE1", ...extra,
});
async function identify(extra: Record<string, unknown> = {}, descriptor = close(1)) {
  const res = await call(kioskPunch, req("POST", "/api/punch", scan(descriptor, extra), device));
  expect(res.status).toBe(200);
  return res.json() as Promise<{ identity: string; slip: string; moment: "IN" | "OUT"; templateId: string; similarity: number; employee: { id: string } }>;
}
const punch = (id: { identity: string; slip?: string; moment: string; templateId?: string }, extra: Record<string, unknown> = {}, descriptor = close(1)) =>
  call(kioskPunch, req("POST", "/api/punch", {
    action: "punch", identity: id.identity, ...(id.slip ? { slip: id.slip } : {}), moment: id.moment,
    evidence: evidence(descriptor, id.templateId ? { templateId: id.templateId } : {}), ...extra,
  }, device));

describe("punch pipeline audit fixes", () => {
  let t: TestDb;
  let shiftId = "";

  beforeAll(async () => {
    t = await startTestDb("punch-audit-fixes");
    shared.db = t.db;
  }, 180_000);

  beforeEach(async () => {
    shared.role = "EMPLOYEE";
    shared.sub = "u";
    shared.employeeId = "e";
    const db = shared.db;
    await db.rateLimitBucket.deleteMany({});
    await db.notification.deleteMany({});
    await db.auditLog.deleteMany({});
    await db.scheduledJobRun.deleteMany({});
    await db.hourExtensionRequest.deleteMany({});
    await db.attendanceRecord.deleteMany({});
    await db.overtimeLog.deleteMany({});
    await db.leaveRequest.deleteMany({});
    await db.leaveType.deleteMany({});
    await db.disciplinaryCase.deleteMany({});
    await db.faceAttempt.deleteMany({});
    await db.faceTemplate.deleteMany({});
    await db.punchVerification.deleteMany({});
    await db.punchDevice.deleteMany({});
    await db.shiftAssignment.deleteMany({});
    await db.plantHoliday.deleteMany({});
    await db.employee.deleteMany({});
    await db.location.deleteMany({});
    await db.user.deleteMany({});
    await db.shiftType.deleteMany({});
    await db.companySettings.deleteMany({});
    await db.company.deleteMany({});

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    await db.location.create({ data: { id: "plant-a", companyId: "c", name: "Plant A" } });
    const shift = await db.shiftType.create({
      data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 },
    });
    shiftId = shift.id;
    await db.user.create({ data: { id: "u", companyId: "c", email: "e@example.test", passwordHash: "x", role: "EMPLOYEE" } });
    await db.user.create({ data: { id: "boss-user", companyId: "c", email: "boss@example.test", passwordHash: "x", role: "HR" } });
    await db.user.create({ data: { id: "mgr-user", companyId: "c", email: "mgr@example.test", passwordHash: "x", role: "MANAGER" } });
    await db.employee.create({ data: { id: "boss", companyId: "c", employeeCode: "B", firstName: "Bilal", lastName: "Khan", email: "boss@example.test", dateOfJoining: new Date("2019-01-01"), userId: "boss-user" } });
    await db.employee.create({ data: { id: "mgr", companyId: "c", employeeCode: "M", firstName: "Meera", lastName: "Iyer", email: "mgr@example.test", dateOfJoining: new Date("2019-01-01"), userId: "mgr-user" } });
    await db.employee.create({
      data: { id: "e", companyId: "c", employeeCode: "E", firstName: "Asha", lastName: "Rao", email: "e@example.test", dateOfJoining: new Date("2020-01-01"), userId: "u", locationId: "plant-a", managerId: "boss" },
    });
    await db.shiftAssignment.create({ data: { employeeId: "e", shiftTypeId: shift.id, startDate: new Date("2020-01-01") } });
    await db.faceTemplate.create({ data: { companyId: "c", employeeId: "e", templateId: "t-e", vector: vec(1), samples: 5, quality: 90, enrolledBy: "u", status: "ACTIVE" } });
    await db.faceTemplate.create({ data: { companyId: "c", employeeId: "boss", templateId: "t-b", vector: vec(5), samples: 5, quality: 90, enrolledBy: "u", status: "ACTIVE" } });
    await db.punchDevice.create({ data: { companyId: "c", label: "Front gate", code: "GATE1", keyHash: hash(DEVICE_KEY), requireFace: true, allowBuddy: false, createdBy: "u" } });
  }, 60_000);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await shared.db?.$disconnect();
    await t?.stop();
  }, 180_000);

  // ---------- Security H1 ----------

  it("never sends a face template to the device: roster and kiosk info carry names only", async () => {
    const roster = await call(kioskRoster, req("GET", "/api/punch/roster", undefined, device));
    expect(roster.status).toBe(200);
    const body = await roster.json();
    expect(body.rows).toHaveLength(2);
    for (const row of body.rows) expect(Object.keys(row).sort()).toEqual(["code", "employeeId", "name"]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("vector");
    expect(text).not.toContain(String(vec(1)[0]));
    const info = await (await call(kioskInfo, req("GET", "/api/punch", undefined, device))).json();
    expect(JSON.stringify(info)).not.toContain("vector");
  });

  it("identifies the face on the server and ignores any similarity the client sends", async () => {
    // The client claims to be "boss" with a perfect score; the server matches the descriptor itself.
    const id = await identify({ employeeId: "boss", similarity: 1 });
    expect(id.employee.id).toBe("e");
    expect(id.templateId).toBe("t-e");
    expect(id.similarity).toBeLessThan(1);
    expect(id.similarity).toBeGreaterThan(0.9);
    expect(id.moment).toBe("IN");

    // A perfect client similarity does not rescue a wrong face...
    const wrong = await punch(id, {}, vec(9));
    expect(wrong.status).toBe(403);
    // ...and a zero client similarity does not spoil a right one.
    const ok = await call(kioskPunch, req("POST", "/api/punch", {
      action: "punch", identity: id.identity, slip: id.slip, moment: "IN", evidence: evidence(close(1), { similarity: 0, templateId: id.templateId }),
    }, device));
    expect(ok.status).toBe(200);
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.source).toBe("FACE_KIOSK");
    expect(record.punchInSlipId).toBeTruthy();
    const meta = record.biometricJson as { face: { similarity: number } };
    expect(meta.face.similarity).toBeGreaterThan(0.9);
    expect(meta.face.similarity).toBeLessThan(1);

    // Nobody close enough: not recognised, nothing issued.
    const nobody = await call(kioskPunch, req("POST", "/api/punch", scan(stranger(1)), device));
    expect(nobody.status).toBe(403);
  });

  it("refuses a replayed stored vector and any kiosk punch without a valid single-use code", async () => {
    // The stored template itself, replayed as a "capture".
    const replayed = await call(kioskPunch, req("POST", "/api/punch", scan(vec(1)), device));
    expect(replayed.status).toBe(403);
    expect((await replayed.json()).error).toContain("copy of a stored face");
    expect(await shared.db.faceAttempt.count({ where: { outcome: "REPLAY_SUSPECTED" } })).toBe(1);

    const id = await identify();
    // No code at all.
    const noSlip = await punch({ identity: id.identity, moment: "IN" });
    expect(noSlip.status).toBe(400);
    // The stored vector as punch evidence, even with a valid code.
    const replayPunch = await punch(id, {}, vec(1));
    expect(replayPunch.status).toBe(403);
    // A code for another action.
    const otherMoment = await punch({ ...id, moment: "OUT" });
    expect(otherMoment.status).toBe(403);
    // A code for another employee.
    const bossId = await identify({}, close(5));
    expect(bossId.employee.id).toBe("boss");
    const otherEmployee = await punch({ identity: id.identity, slip: bossId.slip, moment: "IN" });
    expect(otherEmployee.status).toBe(403);
    // A code that was not issued to an office device.
    const self = await issuePunchSlip({ companyId: "c", employeeId: "e", purpose: "SELF", moment: "IN" });
    const notKiosk = await punch({ identity: id.identity, slip: self.token, moment: "IN" });
    expect(notKiosk.status).toBe(400);
    expect(await shared.db.attendanceRecord.count({ where: { checkInAt: { not: null } } })).toBe(0);

    // The genuine punch succeeds once; the same code cannot be used again.
    expect((await punch(id)).status).toBe(200);
    await shared.db.attendanceRecord.deleteMany({});
    const reused = await punch(id);
    expect(reused.status).toBe(400);
    expect((await reused.json()).error).toContain("already used");
  });

  it("checks in and out end to end with server matching and server-chosen actions", async () => {
    const first = await identify();
    expect(first.moment).toBe("IN");
    expect((await punch(first)).status).toBe(200);
    const second = await identify();
    expect(second.moment).toBe("OUT");
    const out = await punch(second);
    expect(out.status).toBe(200);
    expect((await out.json()).record.checkOutAt).toBeTruthy();
  });

  it("records only check-ins on an IN phone and only check-outs on an OUT phone", async () => {
    const OUT_KEY = "pdev_gate2_testkey_for_punch_audit";
    const outPhone = { "x-device-key": OUT_KEY };
    await shared.db.punchDevice.update({ where: { companyId_code: { companyId: "c", code: "GATE1" } }, data: { direction: "IN" } });
    await shared.db.punchDevice.create({ data: { companyId: "c", label: "Gate exit", code: "GATE2", keyHash: hash(OUT_KEY), requireFace: true, allowBuddy: false, direction: "OUT", createdBy: "u" } });
    const scanAt = (headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
      call(kioskPunch, req("POST", "/api/punch", scan(close(1), extra), headers));
    const punchAt = (headers: Record<string, string>, id: { identity: string; slip: string; moment: string; templateId: string }) =>
      call(kioskPunch, req("POST", "/api/punch", {
        action: "punch", identity: id.identity, slip: id.slip, moment: id.moment,
        evidence: evidence(close(1), { templateId: id.templateId, stationId: headers === outPhone ? "GATE2" : "GATE1" }),
      }, headers));

    const info = await (await call(kioskInfo, req("GET", "/api/punch", undefined, device))).json();
    expect(info.device.direction).toBe("IN");

    // The IN phone never issues a check-out, whatever the screen asks for.
    const asked = await scanAt(device, { moment: "OUT" });
    expect(asked.status).toBe(400);
    expect((await asked.json()).error).toMatch(/only records check-in/i);

    // Before the middle of the shift, an OUT scan with no check-in is someone
    // who has not checked in yet: sent to the IN phone, no HR report.
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "08:50") });
    const notYet = await scanAt(outPhone);
    expect(notYet.status).toBe(409);
    expect((await notYet.json()).error).toMatch(/check in at the check-in phone first/i);
    expect(await shared.db.auditLog.count({ where: { action: "ATTENDANCE_MISSED_CHECK_IN" } })).toBe(0);

    // Later in the day, a check-out before any check-in: kept for HR review, nothing invented.
    vi.setSystemTime(at("2026-12-23", "14:00"));
    const early = await (await scanAt(outPhone)).json();
    expect(early.moment).toBe("OUT");
    const missed = await (await punchAt(outPhone, early)).json();
    expect(missed.missedIn).toBe(true);
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e" } })).toBe(0);

    const inScan = await (await scanAt(device)).json();
    expect(inScan.moment).toBe("IN");
    const checkedIn = await punchAt(device, inScan);
    expect(checkedIn.status).toBe(200);
    expect((await checkedIn.json()).record.checkInAt).toBeTruthy();

    // A second scan at the IN phone points the worker to the OUT phone.
    const again = await scanAt(device);
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/already checked in\. use the check-out phone/i);

    const outScan = await (await scanAt(outPhone)).json();
    expect(outScan.moment).toBe("OUT");
    // An OUT punch code is refused at the IN phone before anything else.
    const crossed = await punchAt(device, outScan);
    expect(crossed.status).toBe(400);
    const out = await punchAt(outPhone, outScan);
    expect(out.status).toBe(200);
    expect((await out.json()).record.checkOutAt).toBeTruthy();

    expect((await scanAt(outPhone)).status).toBe(409);
    const done = await scanAt(device);
    expect(done.status).toBe(409);
    expect((await done.json()).error).toMatch(/already checked in and out today/i);
    const rows = await shared.db.attendanceRecord.findMany({ where: { employeeId: "e" }, select: { checkInAt: true, checkOutAt: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0].checkInAt && rows[0].checkOutAt).toBeTruthy();
  });

  it("requires a fresh device position when the device or its plant has a geofence", async () => {
    await shared.db.punchDevice.updateMany({ data: { latitude: 19.07, longitude: 72.87, radius: 100 } });
    const info = await (await call(kioskInfo, req("GET", "/api/punch", undefined, device))).json();
    expect(info.device.requiresLocation).toBe(true);
    const id = await identify();
    expect((await punch(id)).status).toBe(400);
    expect((await punch(id, { lat: 19.07, lng: 72.87, accuracy: 10, locatedAt: new Date(Date.now() - 10 * 60_000).toISOString() })).status).toBe(400);
    expect((await punch(id, { lat: 19.2, lng: 72.87, accuracy: 10, locatedAt: new Date().toISOString() })).status).toBe(403);
    expect((await punch(id, { lat: 19.0701, lng: 72.8701, accuracy: 10, locatedAt: new Date().toISOString() })).status).toBe(200);

    // A device without its own coordinates inherits its plant's fence.
    await shared.db.attendanceRecord.deleteMany({});
    await shared.db.location.update({ where: { id: "plant-a" }, data: { geoLat: 18.52, geoLng: 73.85, geoFenceRadiusM: 150 } });
    await shared.db.punchDevice.updateMany({ data: { latitude: null, longitude: null, locationId: "plant-a" } });
    const again = await identify();
    expect((await punch(again)).status).toBe(400);
    expect((await punch(again, { lat: 18.5201, lng: 73.8501, accuracy: 5, locatedAt: new Date().toISOString() })).status).toBe(200);
  });

  it("limits scans per employee and unrecognised faces per device, and reports the burst once", async () => {
    for (let i = 0; i < 8; i++) await identify();
    const limited = await call(kioskPunch, req("POST", "/api/punch", scan(close(1)), device));
    expect(limited.status).toBe(429);
    await call(kioskPunch, req("POST", "/api/punch", scan(close(1)), device));
    const bursts = await shared.db.auditLog.findMany({ where: { action: "KIOSK_PUNCH_BURST" } });
    expect(bursts).toHaveLength(1);
    expect(bursts[0].entityId).toBe("e");
    expect(await shared.db.notification.count({ where: { userId: "boss-user" } })).toBe(1);

    await shared.db.rateLimitBucket.deleteMany({});
    for (let i = 0; i < 15; i++) {
      expect((await call(kioskPunch, req("POST", "/api/punch", scan(stranger(10 + i)), device))).status).toBe(403);
    }
    // The device is paused even for a face it would recognise.
    expect((await call(kioskPunch, req("POST", "/api/punch", scan(close(1)), device))).status).toBe(429);
    expect(await shared.db.auditLog.count({ where: { action: "KIOSK_PUNCH_BURST", entity: "PunchDevice" } })).toBe(1);
  });

  // ---------- Presence ----------

  it("lets a manager verify only their own team when the policy has no verifier allowlist", async () => {
    const policy = { ...DEFAULT_BIOMETRIC_POLICY, buddyPunch: true, supervisorIds: [] };
    const base = { companyId: "c", employeeId: "e", operatorRole: "MANAGER", policy };
    await expect(verifyPresence({ ...base, operatorEmployeeId: "mgr", operatorUserId: "mgr-user" })).rejects.toThrow("their own team");
    await shared.db.employee.update({ where: { id: "e" }, data: { managerId: "mgr" } });
    // Team member: the gate moves on to the face requirement.
    await expect(verifyPresence({ ...base, operatorEmployeeId: "mgr", operatorUserId: "mgr-user" })).rejects.toThrow("Look at the camera");
    // HR is not limited to a team.
    await expect(verifyPresence({ ...base, operatorRole: "HR", operatorEmployeeId: "boss", operatorUserId: "boss-user" })).rejects.toThrow("Look at the camera");
  });

  // ---------- G6: suspension ----------

  it("refuses punch-in on a suspension day on the kiosk and the phone", async () => {
    const today = dateOnlyInTimeZone(new Date(), TZ);
    await shared.db.disciplinaryCase.create({
      data: { companyId: "c", employeeId: "e", caseNo: "DC-1", category: "Misconduct", incidentDate: addCalendarDays(today, -10), description: "Test", createdById: "boss-user", action: "SUSPENSION", status: "DECIDED", actionFrom: addCalendarDays(today, -1), actionTo: addCalendarDays(today, 1) },
    });
    const kiosk = await punch(await identify());
    expect(kiosk.status).toBe(403);
    expect((await kiosk.json()).error).toBe("You are under suspension on this date");
    const phone = await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}));
    expect(phone.status).toBe(403);
    expect((await phone.json()).error).toBe("You are under suspension on this date");
    expect(await shared.db.attendanceRecord.count({ where: { checkInAt: { not: null } } })).toBe(0);
    expect(await shared.db.auditLog.count({ where: { action: "PUNCH_REFUSED_SUSPENDED" } })).toBe(2);
  });

  // ---------- Workforce H1: forgotten day-shift checkout ----------

  it("does not close yesterday's forgotten day-shift check-in, and lets today's check-in through", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "10:00") });
    await shared.db.attendanceRecord.create({
      data: { companyId: "c", employeeId: "e", date: day("2026-12-22"), shiftTypeId: shiftId, checkInAt: at("2026-12-22", "09:00"), status: "PRESENT" },
    });
    const out = await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}));
    expect(out.status).toBe(409);
    expect((await out.json()).error).toBe("Your check-in from 2026-12-22 is still open: submit a regularization");
    // Nothing was closed and no overtime appeared.
    expect((await shared.db.attendanceRecord.findFirstOrThrow({ where: { date: day("2026-12-22") } })).checkOutAt).toBeNull();
    expect(await shared.db.overtimeLog.count()).toBe(0);
    // The kiosk offers IN, and today's check-in is accepted.
    expect((await identify()).moment).toBe("IN");
    const inRes = await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}));
    expect(inRes.status).toBe(200);
    expect((await shared.db.attendanceRecord.findFirstOrThrow({ where: { date: day("2026-12-23") } })).checkInAt).toBeTruthy();
  });

  it("still closes last night's night shift within the grace", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "07:00") });
    const night = await shared.db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", breakMinutes: 30, isNightShift: true, workingDays: 7 } });
    await shared.db.attendanceRecord.create({
      data: { companyId: "c", employeeId: "e", date: day("2026-12-22"), shiftTypeId: night.id, checkInAt: at("2026-12-22", "22:00"), status: "PRESENT" },
    });
    const out = await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}));
    expect(out.status).toBe(200);
  });

  // ---------- M10: half-day leave ----------

  it("keeps HALF_DAY and counts no late arrival under an approved half-day leave", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "14:00") });
    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Casual", code: "CL" } });
    await shared.db.leaveRequest.create({ data: { employeeId: "e", leaveTypeId: type.id, startDate: day("2026-12-23"), endDate: day("2026-12-23"), days: 0.5, isHalfDay: true, reason: "Morning off", status: "APPROVED" } });
    await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e", date: day("2026-12-23"), status: "HALF_DAY", notes: "Approved half-day" } });
    const inRes = await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}));
    expect(inRes.status).toBe(200);
    let record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.status).toBe("HALF_DAY");
    expect(record.lateMinutes).toBe(0);
    vi.setSystemTime(at("2026-12-23", "18:00"));
    const outRes = await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}));
    expect(outRes.status).toBe(200);
    record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.status).toBe("HALF_DAY");
    expect(record.lateMinutes).toBe(0);
    expect(record.workedMinutes).toBeGreaterThan(0);
  });

  // ---------- L2: HR-approved overtime survives checkout ----------

  it("does not delete HR-approved overtime when the checkout has no overtime", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "09:00") });
    expect((await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date: day("2026-12-23"), actualMinutes: 60, status: "APPROVED", approvedById: "boss", approvedAt: new Date() } });
    vi.setSystemTime(at("2026-12-23", "17:30"));
    expect((await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    expect(await shared.db.overtimeLog.count({ where: { employeeId: "e", status: "APPROVED" } })).toBe(1);
  });

  it("still clears stale auto-detected overtime on checkout", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-23", "09:00") });
    expect((await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date: day("2026-12-23"), actualMinutes: 60, status: "AUTO_DRAFT" } });
    vi.setSystemTime(at("2026-12-23", "17:30"));
    expect((await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    expect(await shared.db.overtimeLog.count({ where: { employeeId: "e" } })).toBe(0);
  });

  // ---------- D1: retry on serialization failure ----------

  it("retries a check-in and a checkout whose transaction hit a serialization failure", async () => {
    const original = shared.db.$transaction.bind(shared.db);
    let failures = 0;
    vi.spyOn(shared.db, "$transaction").mockImplementation(((...args: Parameters<PrismaClient["$transaction"]>) => {
      if (failures < 1 && typeof args[0] === "function") {
        failures++;
        return Promise.reject(new Prisma.PrismaClientKnownRequestError("could not serialize access", { code: "P2034", clientVersion: "6" }));
      }
      return (original as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as PrismaClient["$transaction"]);
    expect((await call(phoneCheckIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    failures = 0;
    expect((await call(phoneCheckOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    expect(failures).toBe(1);
  });

  // ---------- Machine ingest ----------

  async function machine() {
    return shared.db.punchDevice.create({ data: { companyId: "c", label: "Gate reader", code: "M1", keyHash: hash("pdev_m1_key"), deviceType: "BIOMETRIC_MACHINE", createdBy: "u" } });
  }

  it("marks a machine punch on a plant holiday as HOLIDAY, not LATE (employee-aware holidays)", async () => {
    await shared.db.plantHoliday.create({ data: { companyId: "c", locationId: "plant-a", name: "Plant day", date: day("2026-12-21") } });
    const dev = await machine();
    const [result] = await ingestMachinePunches({ device: dev, punches: [{ employeeCode: "E", punchedAt: at("2026-12-21", "10:30"), direction: "IN" }] });
    expect(result.status).toBe("PROCESSED");
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.status).toBe("HOLIDAY");
    expect(record.lateMinutes).toBe(0);
  });

  it("keeps a machine punch on a suspension day in the log, flagged and not applied", async () => {
    await shared.db.disciplinaryCase.create({
      data: { companyId: "c", employeeId: "e", caseNo: "DC-9", category: "Misconduct", incidentDate: day("2026-12-01"), description: "Test", createdById: "boss-user", action: "SUSPENSION", status: "DECIDED", actionFrom: day("2026-12-20"), actionTo: day("2026-12-21") },
    });
    const dev = await machine();
    const [result] = await ingestMachinePunches({ device: dev, punches: [{ employeeCode: "E", punchedAt: at("2026-12-21", "09:00"), direction: "IN" }] });
    expect(result.status).toBe("IGNORED");
    expect(result.error).toContain("under suspension");
    expect(result.error).toContain("DC-9");
    const log = await shared.db.punchLog.findFirstOrThrow({ where: { id: result.id! } });
    expect(log.status).toBe("IGNORED");
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e" } })).toBe(0);
  });

  it("does not count late under an approved half-day leave for machine punches", async () => {
    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Casual", code: "CL" } });
    await shared.db.leaveRequest.create({ data: { employeeId: "e", leaveTypeId: type.id, startDate: day("2026-12-18"), endDate: day("2026-12-18"), days: 0.5, isHalfDay: true, reason: "Morning off", status: "APPROVED" } });
    const dev = await machine();
    await ingestMachinePunches({ device: dev, punches: [{ employeeCode: "E", punchedAt: at("2026-12-18", "13:45"), direction: "IN" }] });
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.status).toBe("HALF_DAY");
    expect(record.lateMinutes).toBe(0);
  });

  it("resolves each employee-day once per batch", async () => {
    const cache = new DayCache();
    const a = await cache.day("c", "e", day("2026-12-18"));
    const b = await cache.day("c", "e", day("2026-12-18"));
    expect(b).toBe(a);
    await cache.holiday("c", "e", day("2026-12-18"));
    await cache.holiday("c", "e", day("2026-12-18"));
    expect(cache.hits).toBe(2);
    // A whole batch of one employee's punches still lands correctly.
    const dev = await machine();
    const results = await ingestMachinePunches({ device: dev, punches: [
      { employeeCode: "E", punchedAt: at("2026-12-17", "09:00"), direction: "IN" },
      { employeeCode: "E", punchedAt: at("2026-12-17", "13:00") },
      { employeeCode: "E", punchedAt: at("2026-12-17", "18:05"), direction: "OUT" },
    ] });
    expect(results.every((r) => r.status === "PROCESSED")).toBe(true);
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.checkOutAt?.getTime()).toBe(at("2026-12-17", "18:05").getTime());
  });

  it("never re-pays comp-off minutes when overtime is recomputed for a day with an approved hour extension", async () => {
    const settings = await getCompanySettings("c");
    const date = day("2026-12-16");
    const shift = await shared.db.shiftType.findUniqueOrThrow({ where: { id: shiftId } });
    const computed = (otMinutes: number) => ({ status: "PRESENT", lateMinutes: 0, earlyLeaveMinutes: 0, workedMinutes: 540 + otMinutes, otMinutes, otType: "WEEKDAY", otMultiplier: 1.5, isEscalation: false, notes: null }) as Parameters<typeof syncOvertime>[1]["computed"];
    // Everything given as comp-off: no overtime log, and none may appear.
    await shared.db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e", date, sessionEnd: new Date(), requestedAt: new Date(), requestedMinutes: 90, approvedMinutes: 90, compOffMinutes: 90, reason: "Loading", status: "APPROVED" } });
    await shared.db.$transaction((tx) => syncOvertime(tx, { companyId: "c", employeeId: "e", date, shift, settings, computed: computed(90) }));
    expect(await shared.db.overtimeLog.count()).toBe(0);

    // Part paid (30), part comp-off (60): the paid figure is never raised...
    await shared.db.hourExtensionRequest.updateMany({ data: { compOffMinutes: 60 } });
    await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date, actualMinutes: 30, status: "APPROVED", approvedById: "boss" } });
    await shared.db.$transaction((tx) => syncOvertime(tx, { companyId: "c", employeeId: "e", date, shift, settings, computed: computed(120) }));
    expect((await shared.db.overtimeLog.findFirstOrThrow({})).actualMinutes).toBe(30);
    // ...and is cut when the corrected punches no longer support it.
    await shared.db.$transaction((tx) => syncOvertime(tx, { companyId: "c", employeeId: "e", date, shift, settings, computed: computed(70) }));
    expect((await shared.db.overtimeLog.findFirstOrThrow({})).actualMinutes).toBe(10);

    // Without an extension request, auto-detected overtime still syncs as before.
    await shared.db.hourExtensionRequest.deleteMany({});
    await shared.db.overtimeLog.deleteMany({});
    await shared.db.$transaction((tx) => syncOvertime(tx, { companyId: "c", employeeId: "e", date, shift, settings, computed: computed(45) }));
    expect((await shared.db.overtimeLog.findFirstOrThrow({})).actualMinutes).toBe(45);
  });

  // ---------- UI gap 2: legacy health cron ----------

  it("runs the device-health scheduler job from the legacy cron endpoint", async () => {
    const previous = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "s".repeat(32);
    try {
      expect((await call(healthCheck, req("POST", "/api/devices/health/check", {}, { authorization: "Bearer wrong-secret-of-enough-length" }))).status).toBe(401);
      await shared.db.punchDevice.create({ data: { companyId: "c", label: "Old reader", code: "OLD", keyHash: hash("pdev_old"), deviceType: "BIOMETRIC_MACHINE", createdBy: "u", lastHeartbeatAt: new Date(Date.now() - 5 * 3600_000), heartbeatIntervalMin: 15 } });
      const res = await call(healthCheck, req("POST", "/api/devices/health/check", {}, { authorization: `Bearer ${"s".repeat(32)}` }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ checked: 2, alerted: 1, recovered: 0, companies: 1, failed: 0 });
      expect(await shared.db.scheduledJobRun.count({ where: { job: "device-health", companyId: "c", status: "SUCCESS" } })).toBe(1);
      expect(await shared.db.auditLog.count({ where: { action: "PUNCH_DEVICE_OFFLINE_ALERT" } })).toBe(1);
    } finally {
      process.env.CRON_SECRET = previous;
    }
  });
});
