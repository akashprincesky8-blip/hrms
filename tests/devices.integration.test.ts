import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Industrial attendance pipeline: machine ingest (auth, dedupe, direction,
 * unmatched, duplicates, processing, refused writes), CSV import, heartbeat
 * and offline alerts, HR corrections, the exceptions report, device admin,
 * tenant/plant isolation, append-only logs and PunchLog rows written by the
 * existing punch paths.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  session: { sub: "admin-user", role: "ADMIN", companyId: "c", employeeId: "admin-emp" as string | null, loginMethod: "password" as string | undefined },
}));
const session = () => ({ ...shared.session, email: "user@example.test", name: "Test User", tokenVersion: 0 });
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => session(),
  getPunchSession: async () => session(),
  signSession: async () => "test-token",
  SESSION_COOKIE: "nupurhrms_session",
  TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listLogs, POST as ingest } from "../src/app/api/devices/punches/route";
import { POST as importCsv } from "../src/app/api/devices/punches/import/route";
import { POST as heartbeat } from "../src/app/api/devices/heartbeat/route";
import { GET as health } from "../src/app/api/devices/health/route";
import { POST as healthCheck } from "../src/app/api/devices/health/check/route";
import { GET as exceptions } from "../src/app/api/devices/exceptions/route";
import { GET as listCorrections, POST as correct } from "../src/app/api/attendance/corrections/route";
import { GET as listDevices, POST as mutateDevice } from "../src/app/api/punch-devices/route";
import { POST as checkIn } from "../src/app/api/attendance/check-in/route";
import { POST as checkOut } from "../src/app/api/attendance/check-out/route";
import { GET as kioskRoster } from "../src/app/api/punch/roster/route";
import { GET as kioskInfo } from "../src/app/api/punch/route";
import { hashDeviceKey } from "../src/lib/kiosk";
import { addCalendarDays, dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";
import { PAYROLL_LOCKED_MESSAGE } from "../src/lib/attendance";
import { ATTENDANCE_LOCKED_MESSAGE, NO_CHECK_IN_MESSAGE } from "../src/lib/punch-log";

const TZ = "Asia/Kolkata";
const KEYS = { in: "pdev_gatein_key", out: "pdev_gateout_key", both: "pdev_both_key", kiosk: "pdev_kiosk_key", other: "pdev_other_key" };
const CRON = "cron-secret-for-device-health-tests-0123456789";

const json = (method: string, path: string, data?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, ctx: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const push = (key: string | null, punches: unknown[]) => call(ingest, json("POST", "/api/devices/punches", { punches }, key ? { "x-device-key": key } : {}));
const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** Company-local wall clock → ISO with the IST offset, as a machine would send. */
const ist = (day: Date, time: string) => `${ymd(day)}T${time}+05:30`;
const instant = (day: Date, hhmm: string) => zonedDateTimeToUtc(ymd(day), hhmm, TZ)!;

const today = dateOnlyInTimeZone(new Date(), TZ);
// A recent past day whose previous day is in the same month (night shift and absent-day cases).
const D = addCalendarDays(today, addCalendarDays(today, -3).getUTCDate() === 1 ? -4 : -3);
const lockedDay = addCalendarDays(today, -100);
const lockedMonth = ymd(lockedDay).slice(0, 7);

function as(role: string, sub: string, employeeId: string | null, companyId = "c", loginMethod = "password") {
  shared.session = { role, sub, employeeId, companyId, loginMethod };
}

describe("industrial attendance pipeline", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-devices-test-"));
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
    process.env.CRON_SECRET = CRON;
  }, 180_000);

  beforeEach(async () => {
    as("ADMIN", "admin-user", "admin-emp");
    const db = shared.db;
    await db.rateLimitBucket.deleteMany({});
    await db.payrollRun.deleteMany({});
    // Company deletion cascades into the append-only punch log (allowed for FK actions).
    await db.company.deleteMany({});

    for (const [id, code] of [["c", "C"], ["c2", "C2"]]) {
      await db.company.create({ data: { id, name: `Company ${code}`, code } });
      await db.companySettings.create({ data: { companyId: id, otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0, duplicatePunchMinutes: 2 } });
    }
    const plantA = await db.location.create({ data: { companyId: "c", name: "Plant A" } });
    const plantB = await db.location.create({ data: { companyId: "c", name: "Plant B" } });
    ids.plantA = plantA.id;
    ids.plantB = plantB.id;
    const day = await db.shiftType.create({ data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 } });
    const night = await db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", graceMinutes: 10, breakMinutes: 30, workingDays: 7, isNightShift: true } });
    await db.shiftType.create({ data: { companyId: "c2", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 } });

    const person = async (companyId: string, id: string, code: string, role: string | null, locationId: string | null, shiftId?: string) => {
      if (role) await db.user.create({ data: { id: `${id}-user`, companyId, email: `${id}@example.test`, passwordHash: "x", role: role as "ADMIN", mustChangePassword: false } });
      await db.employee.create({
        data: {
          id, companyId, employeeCode: code, firstName: code, lastName: "Worker", email: `${id}@example.test`,
          dateOfJoining: new Date("2020-01-01"), userId: role ? `${id}-user` : null, locationId, defaultShiftId: shiftId ?? null,
        },
      });
    };
    await db.user.create({ data: { id: "admin-user", companyId: "c", email: "admin@example.test", passwordHash: "x", role: "ADMIN", mustChangePassword: false } });
    await db.employee.create({ data: { id: "admin-emp", companyId: "c", employeeCode: "ADM1", firstName: "Admin", lastName: "User", email: "admin@example.test", dateOfJoining: new Date("2019-01-01"), userId: "admin-user" } });
    await person("c", "hr", "HR1", "HR", plantA.id);
    await person("c", "hrplant", "HR2", "HR", plantA.id);
    await db.userPlantAccess.create({ data: { userId: "hrplant-user", locationId: plantA.id } });
    await person("c", "w1", "NYP001", "EMPLOYEE", plantA.id, day.id);
    await person("c", "w2", "NYP002", null, plantB.id, day.id);
    await person("c", "w3", "NYP003", null, plantA.id, night.id);
    await person("c2", "x1", "NYP001", null, null);
    await person("c2", "hrx", "HRX", "HR", null);

    const device = (companyId: string, code: string, key: string, deviceType: string, direction: string, locationId: string | null) =>
      db.punchDevice.create({
        data: {
          companyId, label: code, code, keyHash: hashDeviceKey(key), deviceType: deviceType as "FACE_KIOSK", direction: direction as "IN",
          locationId, createdBy: "admin-user", requireFace: deviceType === "FACE_KIOSK",
        },
      });
    ids.in = (await device("c", "GATE-IN", KEYS.in, "BIOMETRIC_MACHINE", "IN", plantA.id)).id;
    ids.out = (await device("c", "GATE-OUT", KEYS.out, "BIOMETRIC_MACHINE", "OUT", plantB.id)).id;
    ids.both = (await device("c", "RFID-1", KEYS.both, "RFID_READER", "BOTH", plantA.id)).id;
    ids.kiosk = (await device("c", "KIOSK", KEYS.kiosk, "FACE_KIOSK", "BOTH", plantA.id)).id;
    ids.other = (await device("c2", "OTHER", KEYS.other, "BIOMETRIC_MACHINE", "BOTH", null)).id;
  }, 120_000);

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  it("authenticates machines by device key and keeps face kiosks out of the machine ingest", async () => {
    expect((await push(null, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") }])).status).toBe(401);
    expect((await push("pdev_unknown", [{ employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") }])).status).toBe(401);
    expect((await push(KEYS.kiosk, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") }])).status).toBe(403);
    expect((await push(KEYS.in, [])).status).toBe(400);
    const tooMany = Array.from({ length: 1001 }, (_, i) => ({ employeeCode: "NYP001", punchedAt: new Date(instant(D, "09:00").getTime() + i * 1000).toISOString() }));
    expect((await push(KEYS.in, tooMany)).status).toBe(400);
    expect(await shared.db.punchLog.count()).toBe(0);
    // ...and machine keys cannot open the face-kiosk endpoints (roster of face templates, punch).
    expect((await call(kioskRoster, json("GET", "/api/punch/roster", undefined, { "x-device-key": KEYS.in }))).status).toBe(403);
    expect((await call(kioskInfo, json("GET", "/api/punch", undefined, { "x-device-key": KEYS.in }))).status).toBe(403);
    expect((await call(kioskInfo, json("GET", "/api/punch", undefined, { "x-device-key": KEYS.kiosk }))).status).toBe(200);
  });

  it("IN and OUT readers build the attendance day and a re-sent batch is not stored twice", async () => {
    const first = await push(KEYS.in, [{ employeeCode: "nyp001", punchedAt: ist(D, "09:02:00"), direction: "OUT" }]);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body.results[0]).toMatchObject({ status: "PROCESSED", direction: "IN", resent: false });
    const out = await (await push(KEYS.out, [{ employeeCode: "NYP001", punchedAt: ist(D, "18:05:00") }])).json();
    expect(out.results[0]).toMatchObject({ status: "PROCESSED", direction: "OUT" });
    const record = await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "w1", date: D } } });
    expect(record.checkInAt?.toISOString()).toBe(instant(D, "09:02").toISOString());
    expect(record.checkOutAt?.toISOString()).toBe(instant(D, "18:05").toISOString());
    expect(record.status).toBe("PRESENT");
    expect(record.workedMinutes).toBeGreaterThan(400);
    expect(record.source).toBe("BIOMETRIC");
    expect(out.results[0].attendanceId).toBe(record.id);

    const again = await (await push(KEYS.in, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:02:00") }])).json();
    expect(again.results[0]).toMatchObject({ resent: true, status: "PROCESSED" });
    expect(again.summary).toMatchObject({ received: 1, stored: 0, resent: 1 });
    expect(await shared.db.punchLog.count({ where: { companyId: "c" } })).toBe(2);
    const device = await shared.db.punchDevice.findUniqueOrThrow({ where: { id: ids.in } });
    expect(device.lastHeartbeatAt).not.toBeNull();
    // Invalid rows are reported, not stored.
    const bad = await (await push(KEYS.in, [{ employeeCode: "NYP001", punchedAt: "2026-12-10T09:00:00" }, { employeeCode: "NYP001", punchedAt: new Date(Date.now() + 3_600_000).toISOString() }])).json();
    expect(bad.results.map((r: { status: string }) => r.status)).toEqual(["INVALID", "INVALID"]);
  });

  it("keeps unknown codes as UNMATCHED and never matches another tenant's employee", async () => {
    const res = await (await push(KEYS.other, [
      { employeeCode: "NYP002", punchedAt: ist(D, "09:00:00") },
      { employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") },
    ])).json();
    expect(res.results.map((r: { status: string }) => r.status)).toEqual(["UNMATCHED", "PROCESSED"]);
    const unmatched = await shared.db.punchLog.findFirstOrThrow({ where: { companyId: "c2", status: "UNMATCHED" } });
    expect(unmatched).toMatchObject({ employeeId: null, employeeCode: "NYP002" });
    expect(await shared.db.attendanceRecord.count({ where: { companyId: "c" } })).toBe(0);
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "x1" } })).toBe(1);
  });

  it("marks punches inside the duplicate window as DUPLICATE of the first", async () => {
    const res = await (await push(KEYS.both, [
      { employeeCode: "NYP001", punchedAt: ist(D, "09:01:00") },
      { employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") },
    ])).json();
    const original = res.results.find((r: { punchedAt: string }) => r.punchedAt === instant(D, "09:00").toISOString());
    const repeat = res.results.find((r: { punchedAt: string }) => r.punchedAt === instant(D, "09:01").toISOString());
    expect(original.status).toBe("PROCESSED");
    expect(repeat).toMatchObject({ status: "DUPLICATE", duplicateOfId: original.id });
    const later = await (await push(KEYS.both, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:01:45") }])).json();
    expect(later.results[0]).toMatchObject({ status: "DUPLICATE", duplicateOfId: original.id });
    const record = await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "w1", date: D } } });
    expect(record.checkOutAt).toBeNull();
  });

  it("BOTH readers: first punch IN, later punches move OUT; night shifts stay on their start day", async () => {
    const res = await (await push(KEYS.both, [
      { employeeCode: "NYP001", punchedAt: ist(D, "13:00:00") },
      { employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") },
      { employeeCode: "NYP001", punchedAt: ist(D, "18:30:00") },
      { employeeCode: "NYP003", punchedAt: ist(D, "22:05:00") },
      { employeeCode: "NYP003", punchedAt: ist(addCalendarDays(D, 1), "06:03:00") },
    ])).json();
    expect(res.results.every((r: { status: string; direction: string }) => r.status === "PROCESSED" && r.direction === "UNKNOWN")).toBe(true);
    const day = await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "w1", date: D } } });
    expect([day.checkInAt?.toISOString(), day.checkOutAt?.toISOString()]).toEqual([instant(D, "09:00").toISOString(), instant(D, "18:30").toISOString()]);
    const night = await shared.db.attendanceRecord.findMany({ where: { employeeId: "w3" } });
    expect(night).toHaveLength(1);
    expect(ymd(night[0].date)).toBe(ymd(D));
    expect(night[0].checkOutAt?.toISOString()).toBe(instant(addCalendarDays(D, 1), "06:03").toISOString());
  });

  it("marks a refused write as ERROR with a readable message and applies the rest of the batch", async () => {
    await shared.db.payrollRun.create({ data: { companyId: "c", month: lockedMonth, status: "COMPLETED" } });
    const lockDate = addCalendarDays(D, -1);
    await client.query(`CREATE FUNCTION test_attendance_lock() RETURNS trigger AS $$ BEGIN
      IF NEW.date = '${ymd(lockDate)}'::date THEN RAISE EXCEPTION 'HRMS_ATTENDANCE_PERIOD_LOCKED' USING ERRCODE = 'P0001'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_attendance_lock BEFORE INSERT OR UPDATE ON "AttendanceRecord" FOR EACH ROW EXECUTE FUNCTION test_attendance_lock();`);
    try {
      const res = await (await push(KEYS.both, [
        { employeeCode: "NYP001", punchedAt: ist(lockedDay, "09:00:00") },
        { employeeCode: "NYP001", punchedAt: ist(lockDate, "09:00:00") },
        { employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") },
      ])).json();
      expect(res.results.map((r: { status: string }) => r.status)).toEqual(["ERROR", "ERROR", "PROCESSED"]);
      expect(res.results[0].error).toBe(PAYROLL_LOCKED_MESSAGE);
      expect(res.results[1].error).toBe(ATTENDANCE_LOCKED_MESSAGE);
      expect(res.summary).toMatchObject({ processed: 1, error: 2 });
    } finally {
      await client.query(`DROP TRIGGER test_attendance_lock ON "AttendanceRecord"; DROP FUNCTION test_attendance_lock();`);
    }
    const out = await (await push(KEYS.out, [{ employeeCode: "NYP002", punchedAt: ist(D, "18:00:00") }])).json();
    expect(out.results[0]).toMatchObject({ status: "ERROR", error: NO_CHECK_IN_MESSAGE });
    const stored = await shared.db.punchLog.findMany({ where: { status: "ERROR" } });
    expect(stored).toHaveLength(3);
  });

  it("imports a machine CSV export for a chosen device, once", async () => {
    as("HR", "hr-user", "hr");
    const csv = [
      "Employee Code,Date Time,Direction",
      `NYP001,${ymd(D)} 09:00,IN`,
      `NYP001,${ymd(D)} 18:00:30,OUT`,
      `NYP001,yesterday,IN`,
      `GHOST9,${ymd(D)} 09:10,`,
    ].join("\r\n");
    const res = await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.both, csv, fileName: "export.csv" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.importBatch).toMatch(/^imp_\d{8}_[0-9a-f]{10}$/);
    expect(body.summary).toMatchObject({ processed: 2, unmatched: 1, invalid: 1, stored: 3 });
    expect(body.errors[0].line).toBe(4);
    const record = await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "w1", date: D } } });
    expect(record.checkOutAt?.toISOString()).toBe(new Date(instant(D, "18:00").getTime() + 30_000).toISOString());
    expect(await shared.db.punchLog.count({ where: { importBatch: body.importBatch } })).toBe(3);
    expect((await shared.db.punchDevice.findUniqueOrThrow({ where: { id: ids.both } })).lastHeartbeatAt).toBeNull();

    const again = await (await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.both, csv }))).json();
    expect(again.summary).toMatchObject({ stored: 0, resent: 3 });
    expect((await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.kiosk, csv }))).status).toBe(400);
    expect((await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.other, csv }))).status).toBe(404);
    as("HR", "hrplant-user", "hrplant");
    expect((await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.out, csv }))).status).toBe(404);
    as("EMPLOYEE", "w1-user", "w1");
    expect((await call(importCsv, json("POST", "/api/devices/punches/import", { deviceId: ids.both, csv }))).status).toBe(403);
  });

  it("tracks heartbeats and alerts ADMIN/HR once per outage", async () => {
    const hb = await call(heartbeat, json("POST", "/api/devices/heartbeat", {}, { "x-device-key": KEYS.in }));
    expect(hb.status).toBe(200);
    as("HR", "hr-user", "hr");
    const list = await (await call(health, json("GET", "/api/devices/health"))).json();
    const byCode = Object.fromEntries(list.devices.map((d: { code: string; status: string }) => [d.code, d.status]));
    expect(byCode).toMatchObject({ "GATE-IN": "online", "GATE-OUT": "never" });
    expect(byCode.OTHER).toBeUndefined();

    const cron = (secret = CRON) => call(healthCheck, json("POST", "/api/devices/health/check", {}, { authorization: `Bearer ${secret}` }));
    expect((await cron("wrong-secret-wrong-secret-wrong")).status).toBe(401);
    expect(await (await cron()).json()).toMatchObject({ alerted: 0 });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await shared.db.punchDevice.update({ where: { id: ids.in }, data: { lastHeartbeatAt: old, lastSeenAt: old } });
    expect(await (await cron()).json()).toMatchObject({ alerted: 1 });
    const alerts = await shared.db.notification.findMany({ where: { title: { contains: "offline" } } });
    expect(alerts.map((n) => n.userId).sort()).toEqual(["admin-user", "hr-user", "hrplant-user"]);
    expect(await (await cron()).json()).toMatchObject({ alerted: 0 });
    expect(await shared.db.notification.count({ where: { title: { contains: "offline" } } })).toBe(3);

    await call(heartbeat, json("POST", "/api/devices/heartbeat", {}, { "x-device-key": KEYS.in }));
    expect((await shared.db.punchDevice.findUniqueOrThrow({ where: { id: ids.in } })).offlineAlertedAt).toBeNull();
    await shared.db.punchDevice.update({ where: { id: ids.in }, data: { lastHeartbeatAt: old, lastSeenAt: old } });
    expect(await (await cron()).json()).toMatchObject({ alerted: 1 });
    expect(await shared.db.notification.count({ where: { title: { contains: "offline" } } })).toBe(6);
  });

  it("lets HR correct a day with a reason, keeping before/after values, within plant and tenant scope", async () => {
    as("HR", "hr-user", "hr");
    const date = ymd(D);
    expect((await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkIn: "09:30", checkOut: "18:00", reason: "short" }))).status).toBe(400);
    const first = await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkIn: "09:30", checkOut: "18:00", reason: "Machine at gate was offline" }));
    expect(first.status).toBe(201);
    const second = await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkOut: "19:00", reason: "Supervisor confirmed late exit" }));
    expect(second.status).toBe(201);
    const rows = await shared.db.attendanceCorrection.findMany({ where: { employeeId: "w1" }, orderBy: { createdAt: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0].beforeJson).toBeNull();
    expect((rows[0].afterJson as { checkInAt: string }).checkInAt).toBe(instant(D, "09:30").toISOString());
    expect((rows[1].beforeJson as { checkOutAt: string }).checkOutAt).toBe(instant(D, "18:00").toISOString());
    expect((rows[1].afterJson as { checkOutAt: string }).checkOutAt).toBe(instant(D, "19:00").toISOString());
    expect(rows[1].correctedById).toBe("hr-user");
    const record = await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "w1", date: D } } });
    expect(record).toMatchObject({ isRegularized: true, source: "MANUAL" });
    expect(record.status).toBe("LATE");
    expect(await shared.db.auditLog.count({ where: { action: "ATTENDANCE_CORRECTED", entityId: record.id } })).toBe(2);
    expect(await shared.db.notification.count({ where: { userId: "w1-user" } })).toBe(2);
    // Status-only correction.
    const absent = await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkIn: null, checkOut: null, status: "ABSENT", reason: "Worker was not on site, punch was a proxy" }));
    expect(absent.status).toBe(201);
    expect(await shared.db.attendanceRecord.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ status: "ABSENT", checkInAt: null, workedMinutes: 0 });

    const day = await (await call(listCorrections, json("GET", `/api/attendance/corrections?employeeId=w1&date=${date}`))).json();
    expect(day.corrections).toHaveLength(3);
    expect(day.current.status).toBe("ABSENT");

    // Plant scope: limited to Plant A, w2 (Plant B) is invisible.
    await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w2", date, checkIn: "09:00", checkOut: "17:00", reason: "Plant B card reader fault" }));
    as("HR", "hrplant-user", "hrplant");
    expect((await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w2", date, checkIn: "09:00", reason: "Trying another plant" }))).status).toBe(404);
    const scoped = await (await call(listCorrections, json("GET", `/api/attendance/corrections?month=${date.slice(0, 7)}`))).json();
    expect(scoped.corrections.every((c: { employee: { id: string } }) => c.employee.id !== "w2")).toBe(true);
    expect(scoped.corrections.length).toBe(3);

    // Own day, other tenant, employee role, locked payroll, attendance-lock trigger.
    as("HR", "hr-user", "hr");
    expect((await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "hr", date, checkIn: "09:00", reason: "Fixing my own day here" }))).status).toBe(403);
    as("HR", "hrx-user", "hrx", "c2");
    expect((await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkIn: "09:00", reason: "Cross tenant attempt here" }))).status).toBe(404);
    as("EMPLOYEE", "w1-user", "w1");
    expect((await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w2", date, checkIn: "09:00", reason: "Employees cannot correct" }))).status).toBe(403);
    as("HR", "hr-user", "hr");
    await shared.db.payrollRun.create({ data: { companyId: "c", month: lockedMonth, status: "COMPLETED" } });
    const locked = await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date: ymd(lockedDay), checkIn: "09:00", checkOut: "17:00", reason: "Inside a locked payroll month" }));
    expect(locked.status).toBe(409);
    expect((await locked.json()).error).toBe(PAYROLL_LOCKED_MESSAGE);
    await client.query(`CREATE FUNCTION test_attendance_lock() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'HRMS_ATTENDANCE_PERIOD_LOCKED' USING ERRCODE = 'P0001'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_attendance_lock BEFORE INSERT OR UPDATE ON "AttendanceRecord" FOR EACH ROW EXECUTE FUNCTION test_attendance_lock();`);
    try {
      const refused = await call(correct, json("POST", "/api/attendance/corrections", { employeeId: "w1", date, checkIn: "09:00", checkOut: "17:00", reason: "Attendance period is locked" }));
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toBe(ATTENDANCE_LOCKED_MESSAGE);
    } finally {
      await client.query(`DROP TRIGGER test_attendance_lock ON "AttendanceRecord"; DROP FUNCTION test_attendance_lock();`);
    }
    expect(await shared.db.attendanceCorrection.count({ where: { employeeId: "w1" } })).toBe(3);
  });

  it("reports missing, duplicate and unmatched punches per plant", async () => {
    await push(KEYS.in, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") }, { employeeCode: "NYP001", punchedAt: ist(D, "09:01:00") }, { employeeCode: "GHOST1", punchedAt: ist(D, "09:03:00") }]);
    await push(KEYS.out, [{ employeeCode: "NYP002", punchedAt: ist(D, "18:00:00") }, { employeeCode: "GHOST2", punchedAt: ist(D, "18:01:00") }]);
    const prev = addCalendarDays(D, -1);
    await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "w2", date: prev, status: "ABSENT" } });
    await shared.db.punchLog.create({ data: { companyId: "c", employeeId: "w2", punchedAt: instant(prev, "10:00"), direction: "IN", source: "PWA", dedupeKey: "manual-test", status: "PROCESSED" } });

    as("HR", "hr-user", "hr");
    const month = ymd(D).slice(0, 7);
    const all = await (await call(exceptions, json("GET", `/api/devices/exceptions?month=${month}`))).json();
    const kinds = all.rows.map((r: { type: string; employee: { code: string } }) => `${r.type}:${r.employee.code}`).sort();
    expect(kinds).toEqual(["DUPLICATE:NYP001", "IN_WITHOUT_OUT:NYP001", "OUT_WITHOUT_IN:NYP002", "PUNCH_ON_ABSENT_DAY:NYP002"]);
    expect(all.unmatched.map((u: { employeeCode: string }) => u.employeeCode).sort()).toEqual(["GHOST1", "GHOST2"]);
    expect((await call(exceptions, json("GET", "/api/devices/exceptions?month=bad"))).status).toBe(400);

    as("HR", "hrplant-user", "hrplant");
    const scoped = await (await call(exceptions, json("GET", `/api/devices/exceptions?month=${month}`))).json();
    expect(scoped.rows.every((r: { employee: { code: string } }) => r.employee.code === "NYP001")).toBe(true);
    expect(scoped.unmatched.map((u: { employeeCode: string }) => u.employeeCode)).toEqual(["GHOST1"]);
    const logs = await (await call(listLogs, json("GET", "/api/devices/punches?limit=50"))).json();
    expect(logs.logs.some((l: { employeeCode: string }) => l.employeeCode === "NYP002" || l.employeeCode === "GHOST2")).toBe(false);

    as("HR", "hrx-user", "hrx", "c2");
    const other = await (await call(listLogs, json("GET", "/api/devices/punches"))).json();
    expect(other.logs).toEqual([]);
    as("EMPLOYEE", "w1-user", "w1");
    expect((await call(exceptions, json("GET", `/api/devices/exceptions?month=${month}`))).status).toBe(403);
  });

  it("writes a PunchLog row for mobile and PIN-terminal punches in the same transaction", async () => {
    as("EMPLOYEE", "w1-user", "w1");
    const inRes = await call(checkIn, json("POST", "/api/attendance/check-in", {}));
    expect(inRes.status).toBe(200);
    const { record } = await inRes.json();
    const outRes = await call(checkOut, json("POST", "/api/attendance/check-out", {}));
    expect(outRes.status).toBe(200);
    const logs = await shared.db.punchLog.findMany({ where: { employeeId: "w1" }, orderBy: { punchedAt: "asc" } });
    expect(logs.map((l) => [l.direction, l.status, l.source, l.attendanceId, l.deviceId])).toEqual([
      ["IN", "PROCESSED", "PWA", record.id, null],
      ["OUT", "PROCESSED", "PWA", record.id, null],
    ]);
    expect(logs[0].punchedAt.toISOString()).toBe(record.checkInAt);

    // PIN terminal (code session) uses the same route.
    await shared.db.user.create({ data: { id: "w3-user", companyId: "c", email: "w3u@example.test", passwordHash: "x", role: "EMPLOYEE", mustChangePassword: false, pinHash: "x" } });
    await shared.db.employee.update({ where: { id: "w3" }, data: { userId: "w3-user", defaultShiftId: null } });
    as("EMPLOYEE", "w3-user", "w3", "c", "code");
    expect((await call(checkIn, json("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    expect(await shared.db.punchLog.count({ where: { employeeId: "w3", direction: "IN", status: "PROCESSED" } })).toBe(1);

    // A refused punch writes no log.
    expect((await call(checkIn, json("POST", "/api/attendance/check-in", {}))).status).toBe(409);
    expect(await shared.db.punchLog.count({ where: { employeeId: "w3" } })).toBe(1);
  });

  it("keeps raw punch logs append-only", async () => {
    await push(KEYS.in, [{ employeeCode: "NYP001", punchedAt: ist(D, "09:00:00") }]);
    const log = await shared.db.punchLog.findFirstOrThrow({ where: { companyId: "c" } });
    await expect(client.query(`DELETE FROM "PunchLog" WHERE id = $1`, [log.id])).rejects.toThrow(/cannot be deleted/);
    await expect(client.query(`UPDATE "PunchLog" SET "punchedAt" = now() WHERE id = $1`, [log.id])).rejects.toThrow(/append-only/);
    await expect(client.query(`UPDATE "PunchLog" SET "employeeCode" = 'X' WHERE id = $1`, [log.id])).rejects.toThrow(/append-only/);
    await expect(shared.db.punchLog.delete({ where: { id: log.id } })).rejects.toThrow();
    await client.query(`UPDATE "PunchLog" SET status = 'IGNORED' WHERE id = $1`, [log.id]);
    expect((await shared.db.punchLog.findUniqueOrThrow({ where: { id: log.id } })).status).toBe("IGNORED");
  });

  it("validates machine fields on the device admin API", async () => {
    const create = (extra: Record<string, unknown>) => call(mutateDevice, json("POST", "/api/punch-devices", { action: "create", label: "Gate 3 reader", code: `G3-${Math.random().toString(36).slice(2, 7)}`, ...extra }));
    const ok = await create({ deviceType: "BIOMETRIC_MACHINE", direction: "IN", vendor: "Acme", model: "X1", serialNo: "SN-001", ipAddress: "10.0.0.5", heartbeatIntervalMin: 5, requireFace: false });
    expect(ok.status).toBe(200);
    const { id, key } = await ok.json();
    expect(key).toMatch(/^pdev_/);
    expect((await create({ serialNo: "sn-001" })).status).toBe(409);
    expect((await create({ ipAddress: "999.1.1.1" })).status).toBe(400);
    expect((await create({ ipAddress: "fe80::1", serialNo: "SN-002" })).status).toBe(200);
    expect((await create({ heartbeatIntervalMin: 0 })).status).toBe(400);
    expect((await call(mutateDevice, json("POST", "/api/punch-devices", { action: "update", id, direction: "OUT", ipAddress: null }))).status).toBe(200);
    expect((await call(mutateDevice, json("POST", "/api/punch-devices", { action: "update", id, serialNo: "SN-002" }))).status).toBe(409);
    const list = await (await call(listDevices, json("GET", "/api/punch-devices"))).json();
    expect(list.rows.find((d: { id: string }) => d.id === id)).toMatchObject({ deviceType: "BIOMETRIC_MACHINE", direction: "OUT", vendor: "Acme", serialNo: "SN-001", ipAddress: null, heartbeatIntervalMin: 5 });
    // The new key works against the machine ingest right away.
    const res = await (await push(key, [{ employeeCode: "NYP001", punchedAt: ist(D, "18:00:00") }])).json();
    expect(res.results[0]).toMatchObject({ direction: "OUT" });
  });
});
