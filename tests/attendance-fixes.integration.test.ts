import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
 * Attendance audit fixes for the office kiosk and the phone punch, end to end
 * against a real PostgreSQL:
 *  - only a genuine "no open check-in" checkout becomes a missed-IN review,
 *    and its OUT time is kept for HR; every other checkout error reaches the
 *    kiosk as an error;
 *  - a night-shift worker who checked in last night is shown as "in" by
 *    /api/punch/status and can check out on the kiosk;
 *  - the buddy-verifier allowlist matches the verifier's User id;
 *  - a signed-in phone cannot get its punch tagged as a kiosk punch by sending
 *    a device code;
 *  - truncated kiosk lists say so.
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
// Small list limits so truncation can be shown with two faces.
vi.mock("@/lib/kiosk", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/kiosk")>("../src/lib/kiosk");
  return { ...actual, KIOSK_ROSTER_LIMIT: 1, KIOSK_EMPLOYEE_LIMIT: 1 };
});

import { GET as kioskInfo, POST as kioskPunch } from "../src/app/api/punch/route";
import { GET as kioskRoster } from "../src/app/api/punch/roster/route";
import { GET as kioskStatus } from "../src/app/api/punch/status/route";
import { POST as phoneCheckIn } from "../src/app/api/attendance/check-in/route";
import { buddySecret } from "../src/lib/kiosk";
import { addCalendarDays, dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";

const DEVICE_KEY = "pdev_gate1_testkey_for_fixes_suite";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const vec = (seed: number) => Array.from({ length: 128 }, (_, i) => Math.sin(seed + i) / 10);
const close = (seed: number) => vec(seed).map((v, i) => v + Math.sin(i * 3) * 0.002);
const TZ = "Asia/Kolkata";

const req = (method: string, path: string, data?: unknown, deviceKey?: string) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...(deviceKey ? { "x-device-key": deviceKey } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);

const evidence = (descriptor: number[], extra: Record<string, unknown> = {}) => ({
  method: "FACE",
  descriptor,
  similarity: 0.99,
  quality: 90,
  capturedAt: new Date().toISOString(),
  templateId: "t-e",
  stationId: "GATE1",
  ...extra,
});

/** Server-side identification of `close(seed)`; returns the identity and the single-use punch code. */
async function identify(moment: "IN" | "OUT", seed = 1) {
  const res = await call(kioskPunch, req("POST", "/api/punch", { action: "identify", descriptor: close(seed), quality: 90, capturedAt: new Date().toISOString(), moment }, DEVICE_KEY));
  expect(res.status).toBe(200);
  const body = await res.json();
  return { identity: body.identity as string, slip: body.slip as string };
}

describe("attendance audit fixes", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let dayShiftId = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-attendance-fixes-"));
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
    await shared.db.notification.deleteMany({});
    await shared.db.auditLog.deleteMany({});
    await shared.db.attendanceRecord.deleteMany({});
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
    await shared.db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    const shift = await shared.db.shiftType.create({
      data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 },
    });
    dayShiftId = shift.id;
    await shared.db.user.create({ data: { id: "u", companyId: "c", email: "e@example.test", passwordHash: "x", role: "EMPLOYEE" } });
    await shared.db.employee.create({
      data: { id: "e", companyId: "c", employeeCode: "E", firstName: "Asha", lastName: "Rao", email: "e@example.test", dateOfJoining: new Date("2020-01-01"), userId: "u" },
    });
    await shared.db.shiftAssignment.create({ data: { employeeId: "e", shiftTypeId: shift.id, startDate: new Date("2020-01-01") } });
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

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  it("turns only a genuine missing check-in into a missed-IN review, keeping the OUT time", async () => {
    // Invalid face data on OUT is an error for the kiosk, not "checkout noted".
    const invalid = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("OUT")), moment: "OUT", evidence: { method: "FACE", descriptor: [1, 2] } }, DEVICE_KEY));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).missedIn).toBeUndefined();

    // A stale scan likewise.
    const stale = await call(kioskPunch, req("POST", "/api/punch", {
      action: "punch", ...(await identify("OUT")), moment: "OUT",
      evidence: evidence(close(1), { capturedAt: new Date(Date.now() - 60 * 60_000).toISOString() }),
    }, DEVICE_KEY));
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.status).not.toBe(200);

    // Missing face evidence on a face-only device.
    const noFace = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("OUT")), moment: "OUT" }, DEVICE_KEY));
    expect(noFace.status).toBe(400);
    expect(await shared.db.notification.count()).toBe(0);
    expect(await shared.db.auditLog.count({ where: { action: "ATTENDANCE_MISSED_CHECK_IN" } })).toBe(0);

    // A verified face with nothing to close: the genuine missed-IN case.
    const before = Date.now();
    const missed = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("OUT")), moment: "OUT", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(missed.status).toBe(200);
    expect(await missed.json()).toMatchObject({ ok: true, moment: "OUT", missedIn: true });
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: "ATTENDANCE_MISSED_CHECK_IN" } });
    expect(audit.entityId).toBe("e");
    const meta = audit.metaJson as { attemptedOutAt: string; device: string; localDate: string };
    expect(new Date(meta.attemptedOutAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(meta.device).toBe("GATE1");
    const note = await shared.db.notification.findFirstOrThrow({});
    expect(note.userId).toBe("boss-user");
    expect(note.body).toContain(meta.localDate);
    // No attendance hours were invented.
    expect(await shared.db.attendanceRecord.count()).toBe(0);
  });

  it("returns 'check-in too old' to the kiosk instead of reporting a missed check-in", async () => {
    const today = dateOnlyInTimeZone(new Date(), TZ);
    await shared.db.attendanceRecord.create({
      data: { companyId: "c", employeeId: "e", date: addCalendarDays(today, -1), shiftTypeId: dayShiftId, checkInAt: new Date(Date.now() - 40 * 3600_000), status: "PRESENT" },
    });
    const res = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("OUT")), moment: "OUT", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("too old");
    expect(await shared.db.notification.count()).toBe(0);
  });

  it("shows last night's open night shift as checked in and lets the kiosk check it out", async () => {
    // 07:30 in the company timezone: past the 06:00 end of a 22:00 shift.
    const fixedNow = zonedDateTimeToUtc("2026-12-23", "07:30", TZ)!;
    vi.useFakeTimers({ toFake: ["Date"], now: fixedNow });
    const night = await shared.db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", breakMinutes: 30, isNightShift: true, workingDays: 7 } });
    const yesterday = addCalendarDays(dateOnlyInTimeZone(fixedNow, TZ), -1);
    await shared.db.attendanceRecord.create({
      data: { companyId: "c", employeeId: "e", date: yesterday, shiftTypeId: night.id, checkInAt: zonedDateTimeToUtc("2026-12-22", "22:00", TZ)!, status: "PRESENT" },
    });

    const status = await call(kioskStatus, req("GET", "/api/punch/status", undefined, DEVICE_KEY));
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body.date).toBe("2026-12-23");
    expect(body.rows).toEqual([{ employeeId: "e", checkedIn: true, checkedOut: false }]);
    // An old kiosk still sending today's date gets the same live answer.
    const dated = await (await call(kioskStatus, req("GET", "/api/punch/status?date=2026-12-23", undefined, DEVICE_KEY))).json();
    expect(dated.rows).toEqual(body.rows);

    const out = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("OUT")), moment: "OUT", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(out.status).toBe(200);
    const outBody = await out.json();
    expect(outBody.missedIn).toBe(false);
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.date.toISOString().slice(0, 10)).toBe("2026-12-22");
    expect(record.checkOutAt?.getTime()).toBe(fixedNow.getTime());

    const after = await (await call(kioskStatus, req("GET", "/api/punch/status", undefined, DEVICE_KEY))).json();
    expect(after.rows).toEqual([]);
  });

  it("accepts a buddy verifier listed by User id and refuses one who is not listed", async () => {
    await shared.db.faceTemplate.create({
      data: { companyId: "c", employeeId: "boss", templateId: "t-b", vector: vec(5), samples: 5, quality: 90, enrolledBy: "u", status: "ACTIVE" },
    });
    const device = await shared.db.punchDevice.findFirstOrThrow({ where: { code: "GATE1" } });
    const policy = { faceRequired: false, matchThreshold: 0.55, minimumQuality: 55, passkeyRequired: false, buddyPunch: true, supervisorIds: ["boss-user"] };
    await shared.db.companySettings.update({ where: { companyId: "c" }, data: { biometricJson: policy } });

    const buddyPunch = async () =>
      call(kioskPunch, req("POST", "/api/punch", {
        action: "punch", ...(await identify("IN")), moment: "IN",
        evidence: evidence(close(1), { operatorDescriptor: close(5) }),
        operator: { code: "B", secret: buddySecret(device.id, "boss-user", "e") },
      }, DEVICE_KEY));

    const ok = await buddyPunch();
    expect(ok.status).toBe(200);
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: "ATTENDANCE_CHECK_IN_VERIFIED" } });
    expect(audit.userId).toBe("boss-user");

    await shared.db.attendanceRecord.deleteMany({});
    await shared.db.companySettings.update({ where: { companyId: "c" }, data: { biometricJson: { ...policy, supervisorIds: ["someone-else"] } } });
    const refused = await buddyPunch();
    expect(refused.status).toBe(403);
    expect(await shared.db.attendanceRecord.count({ where: { checkInAt: { not: null } } })).toBe(0);
  });

  it("does not let a phone claim an office device", async () => {
    const res = await call(phoneCheckIn, req("POST", "/api/attendance/check-in", { deviceCode: "GATE1" }));
    expect(res.status).toBe(200);
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.source).toBe("PWA");
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: { startsWith: "ATTENDANCE_CHECK_IN" } } });
    expect((audit.metaJson as { device: string | null }).device).toBeNull();
  });

  it("tags a key-authenticated kiosk punch as FACE_KIOSK", async () => {
    const res = await call(kioskPunch, req("POST", "/api/punch", { action: "punch", ...(await identify("IN")), moment: "IN", evidence: evidence(close(1)) }, DEVICE_KEY));
    expect(res.status).toBe(200);
    expect((await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } })).source).toBe("FACE_KIOSK");
  });

  it("says so when the kiosk roster or employee list is cut at its limit", async () => {
    const single = await (await call(kioskRoster, req("GET", "/api/punch/roster", undefined, DEVICE_KEY))).json();
    expect(single).toMatchObject({ truncated: false, limit: 1 });
    expect(single.rows).toHaveLength(1);

    await shared.db.faceTemplate.create({
      data: { companyId: "c", employeeId: "boss", templateId: "t-b", vector: vec(5), samples: 5, quality: 90, enrolledBy: "u", status: "ACTIVE" },
    });
    const cut = await call(kioskRoster, req("GET", "/api/punch/roster", undefined, DEVICE_KEY));
    expect(cut.headers.get("x-roster-truncated")).toBe("1");
    const cutBody = await cut.json();
    expect(cutBody.truncated).toBe(true);
    expect(cutBody.rows).toHaveLength(1);

    const info = await (await call(kioskInfo, req("GET", "/api/punch", undefined, DEVICE_KEY))).json();
    expect(info).toMatchObject({ employeesTruncated: true, rosterTruncated: true, enrolledFaces: 2, rosterLimit: 1 });
    expect(info.employees).toHaveLength(1);
  });
});
