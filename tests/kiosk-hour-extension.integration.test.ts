import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Office kiosk + late-arrival extra time, end to end against a real PostgreSQL.
 *
 * Covers the two flows this release adds:
 *  - a shared office phone (device key, no session) identifies an employee by
 *    face, punches in, then punches out on the same screen, and is refused when
 *    the face does not match or the device key is wrong;
 *  - after checkout the employee asks HR for the extra minutes, an independent
 *    reviewer approves part of them, and the payable part lands in the normal
 *    overtime ledger while the rest becomes compensatory off.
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
  // Request and eligibility accept the terminal's punch session too; here the
  // same (password) session is what the browser holds.
  getPunchSession: async () => sessionFor(),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as kioskInfo, POST as kioskPunch } from "../src/app/api/punch/route";
import { GET as kioskRoster } from "../src/app/api/punch/roster/route";
import { GET as kioskStatus } from "../src/app/api/punch/status/route";
import { GET as hourExtensionList, PATCH as hourExtensionEligibility, POST as hourExtension } from "../src/app/api/attendance/hour-extension/route";
import { PATCH as reviewOvertime } from "../src/app/api/overtime/[id]/route";
import { POST as regularize } from "../src/app/api/attendance/regularize/route";
import { POST as shifts } from "../src/app/api/shifts/route";
import { addCalendarDays, dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";

const DEVICE_KEY = "pdev_gate1_testkey_for_integration";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const vec = (seed: number) => Array.from({ length: 128 }, (_, i) => Math.sin(seed + i) / 10);
const close = (seed: number) => vec(seed).map((v, i) => v + Math.sin(i * 3) * 0.002);

const req = (method: string, path: string, data?: unknown, deviceKey?: string) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...(deviceKey ? { "x-device-key": deviceKey } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);

describe("office kiosk and hour extension", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let shiftId = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-kiosk-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) {
      await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    }
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (o: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 180_000);

  beforeEach(async () => {
    shared.role = "EMPLOYEE";
    shared.sub = "u";
    shared.employeeId = "e";
    // Kiosk rate limits live in PostgreSQL and would otherwise leak between tests.
    await shared.db.rateLimitBucket.deleteMany({});
    await shared.db.attendanceRecord.deleteMany({});
    await shared.db.hourExtensionRequest.deleteMany({});
    await shared.db.regularizationRequest.deleteMany({});
    await shared.db.leaveBalance.deleteMany({});
    await shared.db.leaveType.deleteMany({});
    await shared.db.overtimeLog.deleteMany({});
    await shared.db.faceAttempt.deleteMany({});
    await shared.db.faceTemplate.deleteMany({});
    await shared.db.punchDevice.deleteMany({});
    await shared.db.punchVerification.deleteMany({});
    await shared.db.shiftAssignment.deleteMany({});
    await shared.db.employee.deleteMany({});
    await shared.db.user.deleteMany({});
    await shared.db.shiftType.deleteMany({});
    await shared.db.companySettings.deleteMany({});
    await shared.db.company.deleteMany({});

    await shared.db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await shared.db.companySettings.create({
      data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 },
    });
    const shift = await shared.db.shiftType.create({
      data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 },
    });
    shiftId = shift.id;
    const employee = await shared.db.employee.create({
      data: { id: "e", companyId: "c", employeeCode: "E", firstName: "Asha", lastName: "Rao", email: "e@example.test", dateOfJoining: new Date("2020-01-01") },
    });
    void employee;
    // Open-ended roster assignment: resolveShift falls back to it for any date.
    await shared.db.shiftAssignment.create({
      data: { employeeId: "e", shiftTypeId: shift.id, startDate: new Date("2020-01-01") },
    });
    await shared.db.user.create({ data: { id: "boss-user", companyId: "c", email: "boss@example.test", passwordHash: "x", role: "HR" } });
    await shared.db.employee.create({
      data: { id: "boss", companyId: "c", employeeCode: "B", firstName: "Bilal", lastName: "Khan", email: "boss@example.test", dateOfJoining: new Date("2019-01-01"), userId: "boss-user" },
    });
    await shared.db.faceTemplate.create({
      data: { companyId: "c", employeeId: "e", templateId: "t-e", vector: vec(1), samples: 5, quality: 90, enrolledBy: "u", status: "ACTIVE" },
    });
    await shared.db.punchDevice.create({
      data: { companyId: "c", label: "Front gate", code: "GATE1", keyHash: hash(DEVICE_KEY), requireFace: true, allowBuddy: true, createdBy: "u" },
    });
  }, 60_000);

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  it("serves the kiosk only to a registered device key", async () => {
    expect((await call(kioskInfo, req("GET", "/api/punch"))).status).toBe(401);
    expect((await call(kioskInfo, req("GET", "/api/punch", undefined, "pdev_wrong_" + "x".repeat(20)))).status).toBe(401);
    const ok = await call(kioskInfo, req("GET", "/api/punch", undefined, DEVICE_KEY));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.device.code).toBe("GATE1");
    expect(body.employees.map((e: { code: string }) => e.code)).toEqual(["E"]);
    expect(JSON.stringify(body)).not.toContain("vector");
  });

  it("lists who is enrolled for the device but never sends a face template", async () => {
    const roster = await call(kioskRoster, req("GET", "/api/punch/roster", undefined, DEVICE_KEY));
    expect(roster.status).toBe(200);
    const body = await roster.json();
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toEqual({ employeeId: "e", code: "E", name: "Asha Rao" });
    expect(JSON.stringify(body)).not.toContain("vector");
    expect((await roster.json().catch(() => ({}))).error).toBeUndefined();
  });

  it("checks in and out by face on the same screen and refuses a wrong face", async () => {
    const scan = (descriptor: number[]) => ({ action: "identify", descriptor, quality: 90, capturedAt: new Date().toISOString() });
    const bad = await call(kioskPunch, req("POST", "/api/punch", scan(vec(9)), DEVICE_KEY));
    expect(bad.status).toBe(403);

    const identified = await call(kioskPunch, req("POST", "/api/punch", scan(close(1)), DEVICE_KEY));
    expect(identified.status).toBe(200);
    const { identity, slip, moment } = await identified.json();
    expect(typeof identity).toBe("string");
    expect(typeof slip).toBe("string");
    expect(moment).toBe("IN");

    const evidence = (descriptor: number[]) => ({
      method: "FACE",
      descriptor,
      similarity: 0.99,
      quality: 90,
      capturedAt: new Date().toISOString(),
      templateId: "t-e",
      stationId: "GATE1",
    });

    const wrongFace = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", identity, slip, moment: "IN", evidence: evidence(vec(9)) }, DEVICE_KEY));
        expect(wrongFace.status).toBe(403);

    const checkIn = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", identity, slip, moment: "IN", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(checkIn.status).toBe(200);
    const inBody = await checkIn.json();
    expect(inBody.moment).toBe("IN");
    expect(inBody.record.checkInAt).toBeTruthy();
    expect(inBody.presence.method).toBe("FACE");

    // Same device, same screen: the checkout re-identifies and punches out.
    const reidentified = await (await call(kioskPunch, req("POST", "/api/punch", scan(close(1)), DEVICE_KEY))).json();
    // The server decides the action from the day's punches.
    expect(reidentified.moment).toBe("OUT");
    const checkOut = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", identity: reidentified.identity, slip: reidentified.slip, moment: "OUT", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(checkOut.status).toBe(200);
    expect((await checkOut.json()).record.checkOutAt).toBeTruthy();

    const status = await call(kioskStatus, req("GET", "/api/punch/status", undefined, DEVICE_KEY));
    const rows = (await status.json()).rows;
    expect(rows[0]).toMatchObject({ employeeId: "e", checkedIn: true, checkedOut: true });

    // The button state is derived from that endpoint, and the punches are real.
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.checkInAt).toBeTruthy();
    expect(record.checkOutAt).toBeTruthy();
    expect(record.shiftTypeId).toBe(shiftId);
  });

  it("records a face attempt for a rejected match so HR can see repeated failures", async () => {
    const identified = await call(kioskPunch, req("POST", "/api/punch", { action: "identify", descriptor: close(1), quality: 90, capturedAt: new Date().toISOString() }, DEVICE_KEY));
    const { identity, slip } = await identified.json();
    await call(kioskPunch, req("POST", "/api/punch", {
      action: "punch",
      identity,
      slip,
      moment: "IN",
      evidence: { method: "FACE", descriptor: vec(9), similarity: 0.99, quality: 90, capturedAt: new Date().toISOString(), templateId: "t-e", stationId: "GATE1" },
    }, DEVICE_KEY));
    const attempts = await shared.db.faceAttempt.findMany({ where: { employeeId: "e" } });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe("NO_MATCH");
  });

  it("reports extra minutes after checkout and lets only a different approver decide", async () => {
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    // 18:00 closing in the company timezone (Asia/Kolkata) = 12:30 UTC.
    const shiftEnd = zonedDateTimeToUtc(today.toISOString().slice(0, 10), "18:00", "Asia/Kolkata")!;
    const checkOutAt = new Date(shiftEnd.getTime() + 95 * 60_000);
    await shared.db.attendanceRecord.create({
      data: {
        companyId: "c", employeeId: "e", date: today, shiftTypeId: shiftId,
        checkInAt: new Date(shiftEnd.getTime() - 9 * 3600_000), checkOutAt,
        workedMinutes: 9 * 60 + 95, status: "PRESENT",
      },
    });

    const eligibility = await call(hourExtensionEligibility, req("PATCH", "/api/attendance/hour-extension"));
    const todayInfo = await eligibility.json();
    expect(todayInfo.eligible).toBe(true);
    expect(todayInfo.extraMinutes).toBeGreaterThanOrEqual(95);
    expect(todayInfo.requestableMinutes).toBeLessThanOrEqual(todayInfo.dailyCapMinutes);

    const created = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "request", date: today.toISOString().slice(0, 10), reason: "Finished the dispatch loading" }));
    expect(created.status).toBe(200);
    const request = (await created.json()).request;

    // The requester cannot approve their own request.
    const selfReview = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: true }));
    expect(selfReview.status).toBe(403);

    shared.role = "HR";
    shared.sub = "boss-user";
    shared.employeeId = "boss";
    const list = await (await call(hourExtensionList, req("GET", "/api/attendance/hour-extension"))).json();
    expect(list.rows[0].canReview).toBe(true);
    expect(list.policy.compOffEnabled).toBe(true);
    expect(list.policy.compOffLeaveType).toBe(false);

    // Without a Comp Off leave type there is nowhere to credit comp-off.
    const noType = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: true, approvedMinutes: 60, compOffMinutes: 48 }));
    expect(noType.status).toBe(409);
    expect((await noType.json()).error).toContain('"CO"');
    expect((await shared.db.hourExtensionRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe("PENDING");
    const co = await shared.db.leaveType.create({ data: { companyId: "c", name: "Comp Off", code: "CO", annualQuota: 0 } });

    // Too few minutes to be a tenth of a day is refused rather than lost.
    const tiny = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: true, approvedMinutes: 60, compOffMinutes: 20 }));
    expect(tiny.status).toBe(400);

    const approved = await call(hourExtension, req("POST", "/api/attendance/hour-extension", {
      action: "review", id: request.id, approve: true, approvedMinutes: 60, compOffMinutes: 48, note: "Approved 1 hour, 48 min comp-off",
    }));
    expect(approved.status).toBe(200);
    const decision = await approved.json();
    expect(decision.approvedMinutes).toBe(60);
    expect(decision.compOffMinutes).toBe(48);
    expect(decision.compOffDays).toBe(0.1);

    const stored = await shared.db.hourExtensionRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(stored.status).toBe("APPROVED");
    expect(stored.compOffMinutes).toBe(48);

    // Comp-off is credited to the CO leave balance (8 h day: 48 min = 0.1 day).
    const balance = await shared.db.leaveBalance.findFirstOrThrow({ where: { employeeId: "e", leaveTypeId: co.id } });
    expect(Number(balance.entitled)).toBe(0.1);
    // ...and tracked as a credit that lapses compOffExpiryDays (default 90) after it was earned.
    const credit = await shared.db.compOffCredit.findFirstOrThrow({ where: { employeeId: "e", leaveTypeId: co.id } });
    expect(Number(credit.days)).toBe(0.1);
    expect(credit.sourceId).toBe(request.id);
    expect(credit.expiresOn!.getTime() - credit.earnedOn.getTime()).toBe(90 * 86_400_000);

    // Payable minutes (60 - 48) flow into the normal overtime ledger.
    const ot = await shared.db.overtimeLog.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(ot.actualMinutes).toBe(12);
    expect(stored.overtimeLogId).toBe(ot.id);
    expect(ot.status).toBe("APPROVED");
    expect(Number(ot.multiplier)).toBeGreaterThan(1);

    // A second review cannot change an already-approved request.
    const again = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: false }));
    expect(again.status).toBe(409);
  });

  it("refuses an extra-time request before checkout and caps it at the daily limit", async () => {
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const barely = await call(hourExtensionEligibility, req("PATCH", "/api/attendance/hour-extension"));
    expect((await barely.json()).eligible).toBe(false);

    // Ten hours past an 18:00 close: more than the 4-hour daily cap, so the
    // requestable amount must be clipped instead of trusted from the client.
    const shiftEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 18, 0));
    await shared.db.attendanceRecord.create({
      data: {
        companyId: "c", employeeId: "e", date: today, shiftTypeId: shiftId,
        checkInAt: new Date(shiftEnd.getTime() - 9 * 3600_000), checkOutAt: new Date(shiftEnd.getTime() + 600 * 60_000),
        workedMinutes: 19 * 60, status: "PRESENT",
      },
    });
    const info = await (await call(hourExtensionEligibility, req("PATCH", "/api/attendance/hour-extension"))).json();
    expect(info.extraMinutes).toBeGreaterThan(0);
    expect(info.requestableMinutes).toBe(info.dailyCapMinutes);
    expect(info.dailyCapMinutes).toBe(4 * 60);
  });

  /** A checked-out day with 95 extra minutes and an auto-detected OT log, plus a pending request for it. */
  async function workedLate(autoOtMinutes: number) {
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const shiftEnd = zonedDateTimeToUtc(today.toISOString().slice(0, 10), "18:00", "Asia/Kolkata")!;
    await shared.db.attendanceRecord.create({
      data: {
        companyId: "c", employeeId: "e", date: today, shiftTypeId: shiftId,
        checkInAt: new Date(shiftEnd.getTime() - 9 * 3600_000), checkOutAt: new Date(shiftEnd.getTime() + 95 * 60_000),
        workedMinutes: 9 * 60 + 95, status: "PRESENT",
      },
    });
    // What checkout writes when pre-approval is not required.
    await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date: today, actualMinutes: autoOtMinutes, status: "APPROVED", approvedAt: new Date() } });
    const created = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "request", date: today.toISOString().slice(0, 10), reason: "Finished the dispatch loading" }));
    expect(created.status).toBe(200);
    shared.role = "HR";
    shared.sub = "boss-user";
    shared.employeeId = "boss";
    return { today, request: (await created.json()).request as { id: string; requestedMinutes: number } };
  }

  it("takes auto-detected overtime back out when the extra time is rejected", async () => {
    const { request } = await workedLate(120);
    const rejected = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: false, note: "Not authorised" }));
    expect(rejected.status).toBe(200);
    // 120 auto minutes minus the 95 rejected leaves 25 (e.g. an early start).
    const ot = await shared.db.overtimeLog.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(ot.actualMinutes).toBe(120 - request.requestedMinutes);
  });

  it("removes the day's overtime entirely when everything is rejected or given as comp-off", async () => {
    const { request } = await workedLate(90);
    await shared.db.leaveType.create({ data: { companyId: "c", name: "Comp Off", code: "CO", annualQuota: 0 } });
    const approved = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: request.id, approve: true, approvedMinutes: 48, compOffMinutes: 48 }));
    expect(approved.status).toBe(200);
    expect(await shared.db.overtimeLog.count({ where: { employeeId: "e" } })).toBe(0);
  });

  it("offers extra time for a night shift that closed after midnight, on the shift's start date", async () => {
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const yesterday = addCalendarDays(today, -1);
    const night = await shared.db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", breakMinutes: 30, isNightShift: true, workingDays: 7 } });
    const closing = zonedDateTimeToUtc(today.toISOString().slice(0, 10), "06:00", "Asia/Kolkata")!;
    await shared.db.attendanceRecord.create({
      data: {
        companyId: "c", employeeId: "e", date: yesterday, shiftTypeId: night.id,
        checkInAt: new Date(closing.getTime() - 8 * 3600_000), checkOutAt: new Date(closing.getTime() + 90 * 60_000),
        workedMinutes: 8 * 60 + 60, status: "PRESENT",
      },
    });
    const info = await (await call(hourExtensionEligibility, req("PATCH", "/api/attendance/hour-extension"))).json();
    expect(info.date).toBe(yesterday.toISOString().slice(0, 10));
    expect(info.eligible).toBe(true);
    expect(info.extraMinutes).toBe(90);
    const created = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "request", date: info.date, reason: "Night dispatch ran late" }));
    expect(created.status).toBe(200);
  });

  it("keeps a pre-approved future overtime request at zero worked minutes", async () => {
    const future = addCalendarDays(dateOnlyInTimeZone(new Date(), "Asia/Kolkata"), 3);
    const log = await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date: future, plannedMinutes: 120, reason: "Stock count", status: "PENDING" } });
    shared.role = "HR";
    shared.sub = "boss-user";
    shared.employeeId = "boss";
    const res = await reviewOvertime(req("PATCH", `/api/overtime/${log.id}`, { status: "APPROVED" }), { params: Promise.resolve({ id: log.id }) });
    expect(res.status).toBe(200);
    const stored = await shared.db.overtimeLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(stored.status).toBe("APPROVED");
    expect(stored.actualMinutes).toBe(0);
    expect(stored.plannedMinutes).toBe(120);
  });

  it("refuses to reopen an approved regularization but allows retrying a rejected one", async () => {
    const day = addCalendarDays(dateOnlyInTimeZone(new Date(), "Asia/Kolkata"), -3);
    const body = { date: day.toISOString().slice(0, 10), checkIn: "09:00", checkOut: "18:00", reason: "Forgot to punch" };
    await shared.db.regularizationRequest.create({ data: { employeeId: "e", date: day, checkInAt: new Date(), checkOutAt: new Date(), reason: "x", status: "APPROVED" } });
    const again = await call(regularize, req("POST", "/api/attendance/regularize", body));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toContain("already approved");
    await shared.db.regularizationRequest.updateMany({ where: { employeeId: "e" }, data: { status: "REJECTED" } });
    expect((await call(regularize, req("POST", "/api/attendance/regularize", body))).status).toBe(201);
  });

  it("edits and withdraws an upcoming roster entry, restoring the previous shift", async () => {
    shared.role = "HR";
    shared.sub = "boss-user";
    shared.employeeId = "boss";
    const night = await shared.db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", isNightShift: true } });
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const start = addCalendarDays(today, 5);
    const assigned = await call(shifts, req("POST", "/api/shifts", { action: "assign", employeeId: "e", shiftTypeId: night.id, startDate: start.toISOString().slice(0, 10) }));
    expect(assigned.status).toBe(201);
    const { assignment } = await assigned.json();

    const moved = addCalendarDays(today, 8);
    const edited = await call(shifts, req("POST", "/api/shifts", { action: "update-assignment", id: assignment.id, startDate: moved.toISOString().slice(0, 10) }));
    expect(edited.status).toBe(200);
    const previous = await shared.db.shiftAssignment.findFirstOrThrow({ where: { employeeId: "e", shiftTypeId: shiftId } });
    expect(previous.endDate?.toISOString().slice(0, 10)).toBe(addCalendarDays(moved, -1).toISOString().slice(0, 10));

    // The general shift is still in use, so it cannot be deleted.
    expect((await call(shifts, req("POST", "/api/shifts", { action: "delete", id: shiftId }))).status).toBe(409);

    const removed = await call(shifts, req("POST", "/api/shifts", { action: "delete-assignment", id: assignment.id }));
    expect(removed.status).toBe(200);
    expect((await shared.db.shiftAssignment.findFirstOrThrow({ where: { id: previous.id } })).endDate).toBeNull();

    // A shift that has already started is history and cannot be edited.
    expect((await call(shifts, req("POST", "/api/shifts", { action: "delete-assignment", id: previous.id }))).status).toBe(409);
  });
});
