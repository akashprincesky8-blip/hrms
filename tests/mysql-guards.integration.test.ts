/**
 * Smoke test of the MySQL guard migration (prisma/migrations/*_mysql_guards):
 * every trigger, the CHECK constraints and every functional unique index fire
 * on a real MySQL server.
 *
 * Standalone on purpose: it creates its own `hrms_t_guards_*` database
 * (database default collation utf8mb4_general_ci, like the production server,
 * so collation mix-ups in the stored routines show up), applies the
 * migrations with `prisma migrate deploy` (the production path), seeds through
 * Prisma and drops the database at the end. Server: TEST_MYSQL_URL
 * (default mysql://root:root@127.0.0.1:3306).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import mysql from "mysql2/promise";
import { Prisma, PrismaClient } from "@prisma/client";
import { databaseErrorResponse } from "../src/lib/api";
import { lockKey, withTxFlag } from "../src/lib/db-lock";

const SERVER = (process.env.TEST_MYSQL_URL ?? "mysql://root:root@127.0.0.1:3306").replace(/\/+$/, "");
const DATABASE = `hrms_t_guards_${process.pid}_${Math.floor(Date.now() / 1000).toString(36)}${randomBytes(3).toString("hex")}`;
const URL_ = `${SERVER}/${DATABASE}`;

let db: PrismaClient;
let raw: mysql.Connection;
const ids: Record<string, string> = {};
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const at = (iso: string) => new Date(`${iso}Z`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The rejection of `write`, failing the test when the write goes through. */
async function refusal(write: Promise<unknown>): Promise<unknown> {
  try {
    await write;
  } catch (error) {
    return error;
  }
  throw new Error("expected the database to refuse this write");
}
/** The write is refused with `text`, and the API maps it to `status`. */
async function expectRefused(write: Promise<unknown>, text: RegExp, status = 409) {
  const error = await refusal(write);
  expect(String((error as Error).message)).toMatch(text);
  expect(databaseErrorResponse(error)?.status, String((error as Error).message)).toBe(status);
}
/** Still pending after `ms` (blocked on a lock)? */
async function stillWaiting(p: Promise<unknown>, ms = 600) {
  return Promise.race([p.then(() => "settled", () => "settled"), sleep(ms).then(() => "waiting")]);
}

beforeAll(async () => {
  const admin = await mysql.createConnection({ uri: SERVER });
  await admin.query(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
  await admin.end();
  const root = process.cwd();
  const deploy = spawnSync(process.execPath, [join(root, "node_modules/prisma/build/index.js"), "migrate", "deploy", "--schema", join(root, "prisma/schema.prisma")], {
    cwd: root, encoding: "utf8", env: { ...process.env, DATABASE_URL: URL_, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
  });
  if (deploy.status !== 0) throw new Error(`prisma migrate deploy failed:\n${deploy.stdout}\n${deploy.stderr}`);
  // Same default isolation as src/lib/db.ts (READ COMMITTED).
  db = new PrismaClient({ datasourceUrl: `${URL_}?connection_limit=6`, transactionOptions: { isolationLevel: "ReadCommitted" } });
  raw = await mysql.createConnection({ uri: URL_, dateStrings: true });

  const c1 = await db.company.create({ data: { name: "Guard Co", code: `G${randomBytes(3).toString("hex")}` } });
  const c2 = await db.company.create({ data: { name: "Other Co", code: `O${randomBytes(3).toString("hex")}` } });
  const l1 = await db.location.create({ data: { companyId: c1.id, name: "Plant 1" } });
  const l2 = await db.location.create({ data: { companyId: c1.id, name: "Plant 2" } });
  const person = (companyId: string, code: string, locationId?: string) => db.employee.create({
    data: { companyId, employeeCode: code, firstName: code, lastName: "T", email: `${code.toLowerCase()}@guard.test`, dateOfJoining: day("2025-01-01"), locationId },
  });
  const e1 = await person(c1.id, "E1", l1.id);
  const e2 = await person(c1.id, "E2", l2.id);
  const x1 = await person(c2.id, "X1");
  const shift = await db.shiftType.create({ data: { companyId: c1.id, name: "General", code: "GEN", startTime: "09:00", endTime: "18:00" } });
  const leaveType = await db.leaveType.create({ data: { companyId: c1.id, name: "Casual", code: "CL" } });
  const client = await db.client.create({ data: { companyId: c1.id, code: "CL1", name: "Client" } });
  const site = await db.workSite.create({ data: { clientId: client.id, name: "Site", address: "Road 1", lat: 18.5, lng: 73.8, radius: 100 } });
  const advance = await db.salaryAdvance.create({ data: { employeeId: e1.id, reason: "Medical", amount: 5000 } });
  const k1 = await db.contractor.create({ data: { companyId: c1.id, name: "Labour Co" } });
  Object.assign(ids, { c1: c1.id, c2: c2.id, l1: l1.id, l2: l2.id, e1: e1.id, e2: e2.id, x1: x1.id, shift: shift.id, leaveType: leaveType.id, site: site.id, advance: advance.id, k1: k1.id });

  // 2026-03: payroll PROCESSING. 2026-05: attendance LOCKED company-wide. 2026-06: LOCKED for plant 2 only.
  await db.payrollRun.create({ data: { companyId: c1.id, month: "2026-03", status: "PROCESSING" } });
  await db.attendancePeriod.create({ data: { companyId: c1.id, month: "2026-05", status: "LOCKED" } });
  await db.attendancePeriod.create({ data: { companyId: c1.id, month: "2026-06", locationId: l2.id, status: "LOCKED" } });
}, 240_000);

afterAll(async () => {
  await raw?.end().catch(() => {});
  await db?.$disconnect().catch(() => {});
  if (!/^hrms_t_/.test(DATABASE)) throw new Error("refusing to drop a non-test database");
  const admin = await mysql.createConnection({ uri: SERVER });
  await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``);
  await admin.end();
}, 120_000);

/** Runs `fn` as payroll's own transaction (HrmsTxFlag payroll_write). */
const asPayroll = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
  db.$transaction((tx) => withTxFlag(tx, "payroll_write", () => fn(tx)), { timeout: 30_000 });

describe("migrations", () => {
  it("installs the guard procedures, triggers, checks and indexes", async () => {
    const [[routines]] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()");
    const [[triggers]] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()");
    expect(Number(routines.n)).toBe(8);
    expect(Number(triggers.n)).toBe(47);
    const [rows] = await raw.query<mysql.RowDataPacket[]>(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS col, COLLATION_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME, COLUMN_NAME) IN (('WebAuthnCredential', 'credentialId'), ('WebAuthnChallenge', 'challenge'), ('IdempotencyKey', 'key'), ('PushSubscription', 'endpoint'))",
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.c, row.col).toBe("utf8mb4_bin");
    const [tables] = await raw.query<mysql.RowDataPacket[]>("SELECT DISTINCT TABLE_COLLATION AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '_prisma_migrations'");
    expect(tables.map((t) => t.c)).toEqual(["utf8mb4_unicode_ci"]);
  });
});

describe("payroll period guard (HRMS_PAYROLL_PERIOD_LOCKED)", () => {
  it("refuses new rows in a processing month on every guarded table", async () => {
    const { c1, e1, leaveType, site, shift, advance, k1 } = ids;
    // Rows that need an attendance day of their own (composite foreign key).
    await asPayroll((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-12") } }));
    const writes: [string, () => Promise<unknown>][] = [
      ["AttendanceRecord", () => db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-10") } })],
      ["OvertimeLog", () => db.overtimeLog.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-10") } })],
      ["LeaveRequest (range into the month)", () => db.leaveRequest.create({ data: { employeeId: e1, leaveTypeId: leaveType, startDate: day("2026-02-27"), endDate: day("2026-03-02"), days: 4, reason: "Trip" } })],
      ["RegularizationRequest", () => db.regularizationRequest.create({ data: { employeeId: e1, date: day("2026-03-11"), checkInAt: at("2026-03-11T09:00:00"), checkOutAt: at("2026-03-11T18:00:00"), reason: "Forgot" } })],
      ["LateAdjustment", () => db.lateAdjustment.create({ data: { employeeId: e1, date: day("2026-03-12"), requestedMinutes: 10, reason: "Bus" } })],
      ["GatePass", () => db.gatePass.create({ data: { employeeId: e1, date: day("2026-03-12"), kind: "OFFICIAL", destination: "Bank", reason: "Deposit", expectedAt: at("2026-03-12T12:00:00") } })],
      ["SiteAssignment", () => db.siteAssignment.create({ data: { employeeId: e1, siteId: site, shiftId: shift, date: day("2026-03-13"), purpose: "Install", supervisor: "S", assignedBy: "u" } })],
      ["AdvanceDue", () => db.advanceDue.create({ data: { advanceId: advance, employeeId: e1, date: day("2026-03-31"), amount: 1000 } })],
      ["HourExtensionRequest", () => db.hourExtensionRequest.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-14"), sessionEnd: at("2026-03-14T20:00:00"), requestedAt: at("2026-03-14T20:05:00"), requestedMinutes: 60, reason: "Audit" } })],
      ["ContractorWorker", () => db.contractorWorker.create({ data: { contractorId: k1, name: "W", employeeId: e1, date: day("2026-03-01") } })],
      ["CompensationPolicy (range over the month)", () => db.compensationPolicy.create({ data: { employeeId: e1, date: day("2026-02-01"), expires: day("2026-04-30"), terms: {}, proposedBy: "u" } })],
    ];
    for (const [label, write] of writes) {
      const error = await refusal(write());
      expect(String((error as Error).message), label).toMatch(/HRMS_PAYROLL_PERIOD_LOCKED/);
      expect(databaseErrorResponse(error)?.status, label).toBe(409);
    }
  });

  it("allows open months, payroll's own transaction and rejected compensation policies", async () => {
    const { c1, e1 } = ids;
    await db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-04-10") } });
    await asPayroll((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-15") } }));
    const [[flags]] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM HrmsTxFlag");
    expect(Number(flags.n)).toBe(0);
    await db.compensationPolicy.create({ data: { employeeId: e1, date: day("2026-03-01"), expires: day("2026-03-31"), terms: {}, proposedBy: "u", status: "REJECTED" } });
  });

  it("guards the old month when a row is moved, edited or deleted", async () => {
    const { c1, e1 } = ids;
    const april = await db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-04-11") } });
    await expectRefused(db.attendanceRecord.update({ where: { id: april.id }, data: { date: day("2026-03-16") } }), /HRMS_PAYROLL_PERIOD_LOCKED/);
    const march = await asPayroll((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-03-17") } }));
    await expectRefused(db.attendanceRecord.update({ where: { id: march.id }, data: { notes: "edited" } }), /HRMS_PAYROLL_PERIOD_LOCKED/);
    await expectRefused(db.attendanceRecord.update({ where: { id: march.id }, data: { date: day("2026-04-17") } }), /HRMS_PAYROLL_PERIOD_LOCKED/);
    await expectRefused(db.attendanceRecord.delete({ where: { id: march.id } }), /HRMS_PAYROLL_PERIOD_LOCKED/);
  });

  it("makes a writer wait for an in-flight payroll claim and then refuses it (fresh read under REPEATABLE READ)", async () => {
    const { c1, e1 } = ids;
    let release!: () => void;
    let claimed!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const claimedP = new Promise<void>((resolve) => (claimed = resolve));
    const payroll = db.$transaction(async (tx) => {
      await tx.payrollRun.create({ data: { companyId: c1, month: "2026-08", status: "PROCESSING" } });
      claimed();
      await held;
    }, { timeout: 30_000 });
    await claimedP;
    const writer = db.$transaction(async (tx) => {
      await tx.employee.findFirst({ where: { id: e1 } }); // takes the snapshot before the claim commits
      return tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-08-05") } });
    }, { isolationLevel: "RepeatableRead", timeout: 30_000 });
    writer.catch(() => {});
    expect(await stillWaiting(writer)).toBe("waiting");
    release();
    await payroll;
    await expectRefused(writer, /HRMS_PAYROLL_PERIOD_LOCKED/);
  });

  it("lets concurrent writers of a month run side by side, on a key's first use and later", async () => {
    const { c1, e1, e2 } = ids;
    const pair = async (month: string) => {
      let release!: () => void;
      let wrote!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const wroteP = new Promise<void>((resolve) => (wrote = resolve));
      const first = db.$transaction(async (tx) => {
        await tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day(`${month}-01`) } });
        wrote();
        await held;
      }, { timeout: 30_000 });
      await wroteP;
      const second = db.$transaction((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e2, date: day(`${month}-02`) } }), { timeout: 30_000 });
      const state = await stillWaiting(second, 3000);
      release();
      await Promise.all([first, second]);
      return state;
    };
    // 2026-09: no HrmsLock rows yet (writers leave HrmsLockIntent rows instead).
    expect(await pair("2026-09")).toBe("settled");
    const [intents] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM HrmsLockIntent WHERE lockKey = ?", [`period:${c1}:2026-09`]);
    expect(Number(intents[0].n)).toBeGreaterThan(0);
    // 2026-11: keys exist (as db-lock.ts / a claim leaves them): plain S record locks.
    for (const key of [`period:${c1}:2026-11`, `attlock:${c1}:2026-11`]) await raw.query("INSERT IGNORE INTO HrmsLock (lockKey) VALUES (?)", [key]);
    expect(await pair("2026-11")).toBe("settled");
  });

  it("makes a payroll claim wait for a writer that took the month before its key existed", async () => {
    const { c1, e1 } = ids;
    let release!: () => void;
    let wrote!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const wroteP = new Promise<void>((resolve) => (wrote = resolve));
    const writer = db.$transaction(async (tx) => {
      await tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-12-03") } });
      wrote();
      await held;
    }, { timeout: 30_000 });
    await wroteP;
    const [keys] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM HrmsLock WHERE lockKey = ?", [`period:${c1}:2026-12`]);
    expect(Number(keys[0].n)).toBe(0);
    // A cleanup of intent rows (e.g. a periodic DELETE) cannot remove a live writer's row: it waits on
    // the writer's lock (here until its 2 s lock-wait timeout), so it is safe to run at any time.
    const cleaner = await mysql.createConnection(URL_);
    await cleaner.query("SET SESSION innodb_lock_wait_timeout = 2");
    const cleanup = await cleaner.query("DELETE FROM HrmsLockIntent WHERE lockKey = ?", [`period:${c1}:2026-12`]).then(() => "ran", (e: { errno?: number }) => `errno ${e.errno}`);
    await cleaner.end();
    expect(cleanup).toBe("errno 1205");
    const claim = db.payrollRun.create({ data: { companyId: c1, month: "2026-12", status: "PROCESSING" } });
    claim.catch(() => {});
    expect(await stillWaiting(claim)).toBe("waiting");
    release();
    await writer;
    await claim;
    // The claim cleared the intent rows; later writers wait on the key row and are refused.
    const [intents] = await raw.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM HrmsLockIntent WHERE lockKey = ?", [`period:${c1}:2026-12`]);
    expect(Number(intents[0].n)).toBe(0);
    await expectRefused(db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-12-04") } }), /HRMS_PAYROLL_PERIOD_LOCKED/);
  });

  it("claims the period key exclusively for payroll runs", async () => {
    await db.payrollRun.create({ data: { companyId: ids.c1, month: "2026-07" } });
    const [rows] = await raw.query<mysql.RowDataPacket[]>("SELECT lockKey FROM HrmsLock WHERE lockKey = ?", [`period:${ids.c1}:2026-07`]);
    expect(rows).toHaveLength(1);
    // A writer holding the month shared makes a payroll claim wait.
    let release!: () => void;
    let wrote!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const wroteP = new Promise<void>((resolve) => (wrote = resolve));
    const writer = db.$transaction(async (tx) => {
      await tx.attendanceRecord.create({ data: { companyId: ids.c1, employeeId: ids.e2, date: day("2026-07-03") } });
      wrote();
      await held;
    }, { timeout: 30_000 });
    await wroteP;
    const claim = db.payrollRun.update({ where: { companyId_month: { companyId: ids.c1, month: "2026-07" } }, data: { status: "PROCESSING" } });
    expect(await stillWaiting(claim)).toBe("waiting");
    release();
    await writer;
    await claim;
  });
});

describe("attendance lock guard (Attendance for YYYY-MM is locked)", () => {
  it("refuses attendance inputs of a locked month on all six tables", async () => {
    const { c1, e1 } = ids;
    await asPayroll((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-04") } }));
    const writes: [string, () => Promise<unknown>][] = [
      ["AttendanceRecord", () => db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-05") } })],
      ["RegularizationRequest", () => db.regularizationRequest.create({ data: { employeeId: e1, date: day("2026-05-05"), checkInAt: at("2026-05-05T09:00:00"), checkOutAt: at("2026-05-05T18:00:00"), reason: "Forgot" } })],
      ["LateAdjustment", () => db.lateAdjustment.create({ data: { employeeId: e1, date: day("2026-05-04"), requestedMinutes: 5, reason: "Rain" } })],
      ["AttendanceCorrection", () => db.attendanceCorrection.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-04"), afterJson: {}, reason: "Fix", correctedById: "u" } })],
      ["OvertimeLog", () => db.overtimeLog.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-04") } })],
      ["HourExtensionRequest", () => db.hourExtensionRequest.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-04"), sessionEnd: at("2026-05-04T20:00:00"), requestedAt: at("2026-05-04T20:05:00"), requestedMinutes: 30, reason: "Audit" } })],
    ];
    for (const [label, write] of writes) {
      const error = await refusal(write());
      expect(String((error as Error).message), label).toMatch(/Attendance for 2026-05 is locked/);
      expect(databaseErrorResponse(error)?.status, label).toBe(409);
    }
  });

  it("applies a plant lock only to that plant's employees", async () => {
    const { c1, e1, e2 } = ids;
    await expectRefused(db.attendanceRecord.create({ data: { companyId: c1, employeeId: e2, date: day("2026-06-02") } }), /Attendance for 2026-06 is locked/);
    await db.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-06-02") } });
  });

  it("refuses moving a row out of a locked month and exempts payroll's own transaction", async () => {
    const { c1, e1 } = ids;
    const locked = await asPayroll((tx) => tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-05-06") } }));
    await expectRefused(db.attendanceRecord.update({ where: { id: locked.id }, data: { date: day("2026-04-20") } }), /Attendance for 2026-05 is locked/);
    await expectRefused(db.attendanceRecord.delete({ where: { id: locked.id } }), /Attendance for 2026-05 is locked/);
    await asPayroll((tx) => tx.attendanceRecord.delete({ where: { id: locked.id } }));
  });

  it("holds the attlock key shared, so a lock transition waits for in-flight writes", async () => {
    const { c1, e1 } = ids;
    let release!: () => void;
    let wrote!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const wroteP = new Promise<void>((resolve) => (wrote = resolve));
    const writer = db.$transaction(async (tx) => {
      await tx.attendanceRecord.create({ data: { companyId: c1, employeeId: e1, date: day("2026-10-03") } });
      wrote();
      await held;
    }, { timeout: 30_000 });
    await wroteP;
    const key = `attlock:${c1}:2026-10`;
    const transition = db.$transaction(async (tx) => {
      await lockKey(tx, key); // exclusive: CALL hrms_lock_claim(?) with a bound parameter
    }, { timeout: 30_000 });
    expect(await stillWaiting(transition)).toBe("waiting");
    release();
    await writer;
    await transition;
  });
});

describe("immutable rows", () => {
  it("compensation policies: reviewed ones are frozen, pending ones are rejected rather than deleted", async () => {
    const { e1 } = ids;
    const make = () => db.compensationPolicy.create({ data: { employeeId: e1, date: day("2027-01-01"), expires: day("2027-02-28"), terms: { rate: 1 }, proposedBy: "u" } });
    const policy = await make();
    await db.compensationPolicy.update({ where: { id: policy.id }, data: { note: "fine while pending" } });
    await db.compensationPolicy.update({ where: { id: policy.id }, data: { status: "APPROVED" } });
    await expectRefused(db.compensationPolicy.update({ where: { id: policy.id }, data: { note: "late edit" } }), /Reviewed policies are immutable/);
    await expectRefused(db.compensationPolicy.delete({ where: { id: policy.id } }), /Reviewed policies are immutable/);
    const pending = await db.compensationPolicy.create({ data: { employeeId: e1, date: day("2027-03-01"), expires: day("2027-03-31"), terms: {}, proposedBy: "u" } });
    await expectRefused(db.compensationPolicy.delete({ where: { id: pending.id } }), /Reject policy instead of deleting/);
  });

  it("punch logs are append-only (processing fields may change, raw fields and deletes may not)", async () => {
    const log = await db.punchLog.create({ data: { companyId: ids.c1, employeeCode: "E1", punchedAt: at("2026-11-02T09:00:00"), source: "BIOMETRIC", dedupeKey: "dk-1" } });
    await db.punchLog.update({ where: { id: log.id }, data: { status: "PROCESSED", processedAt: new Date(), employeeId: ids.e1 } });
    await expectRefused(db.punchLog.update({ where: { id: log.id }, data: { punchedAt: at("2026-11-02T08:00:00") } }), /Raw punch logs are append-only/);
    await expectRefused(db.punchLog.update({ where: { id: log.id }, data: { employeeCode: "e1" } }), /Raw punch logs are append-only/);
    await expectRefused(db.punchLog.update({ where: { id: log.id }, data: { direction: "OUT" } }), /Raw punch logs are append-only/);
    await expectRefused(db.punchLog.delete({ where: { id: log.id } }), /Raw punch logs cannot be deleted/);
  });

  it("published statutory rules are versioned, never edited, reopened or deleted", async () => {
    const base = { companyId: ids.c1, kind: "PF", effectiveFrom: day("2026-04-01"), payloadJson: { rate: 12 }, sourceRef: "EPF Act s.6", createdById: "u" };
    const rule = await db.statutoryRule.create({ data: { ...base, status: "PUBLISHED" } });
    await db.statutoryRule.update({ where: { id: rule.id }, data: { notes: "context only" } });
    await expectRefused(db.statutoryRule.update({ where: { id: rule.id }, data: { payloadJson: { rate: 10 } } }), /publish a new version/);
    await expectRefused(db.statutoryRule.update({ where: { id: rule.id }, data: { kind: "pf" } }), /publish a new version/);
    await expectRefused(db.statutoryRule.update({ where: { id: rule.id }, data: { status: "DRAFT" } }), /publish a new version/);
    await expectRefused(db.statutoryRule.delete({ where: { id: rule.id } }), /Published statutory rules cannot be deleted/);
    await db.statutoryRule.update({ where: { id: rule.id }, data: { status: "RETIRED", effectiveTo: day("2026-12-31") } });
    await expectRefused(db.statutoryRule.update({ where: { id: rule.id }, data: { status: "PUBLISHED" } }), /A retired statutory rule cannot be reopened/);
    await expectRefused(db.statutoryRule.delete({ where: { id: rule.id } }), /Published statutory rules cannot be deleted/);
    const draft = await db.statutoryRule.create({ data: base });
    await db.statutoryRule.delete({ where: { id: draft.id } });
  });

  it("contractor rosters stay inside the tenant and on the first of a month", async () => {
    const { k1, e1, x1 } = ids;
    await expectRefused(db.contractorWorker.create({ data: { contractorId: k1, name: "W", employeeId: x1, date: day("2026-11-01") } }), /Invalid contractor assignment/);
    await expectRefused(db.contractorWorker.create({ data: { contractorId: k1, name: "W", employeeId: e1, date: day("2026-11-03") } }), /Check constraint 'roster_month' is violated/, 400);
    await expectRefused(db.contractorWorker.create({ data: { contractorId: k1, name: "W", employeeId: e1 } }), /Check constraint 'roster_month' is violated/, 400);
    const worker = await db.contractorWorker.create({ data: { contractorId: k1, name: "W", employeeId: e1, date: day("2026-11-01") } });
    await expectRefused(db.contractorWorker.update({ where: { id: worker.id }, data: { employeeId: x1 } }), /Invalid contractor assignment/);
    await db.contractorWorker.create({ data: { contractorId: k1, name: "Badge only" } });
  });

  it("lets foreign-key cascades through (MySQL fires no triggers for them)", async () => {
    const other = await db.company.create({ data: { name: "Temp", code: `T${randomBytes(3).toString("hex")}` } });
    await db.punchLog.create({ data: { companyId: other.id, punchedAt: new Date(), source: "WEB", dedupeKey: "dk-cascade" } });
    await db.statutoryRule.create({ data: { companyId: other.id, kind: "PT", effectiveFrom: day("2026-01-01"), payloadJson: {}, sourceRef: "r", createdById: "u", status: "PUBLISHED" } });
    await db.company.delete({ where: { id: other.id } });
    expect(await db.punchLog.count({ where: { companyId: other.id } })).toBe(0);
  });
});

/** Insert a row with only the columns that matter; other NOT NULL columns get type-correct filler. */
async function insertRow(table: string, values: Record<string, unknown>) {
  const [cols] = await raw.query<mysql.RowDataPacket[]>(
    "SELECT COLUMN_NAME AS c, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, DATA_TYPE AS t, COLUMN_TYPE AS ct FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?) ORDER BY ORDINAL_POSITION",
    [table],
  );
  const row: Record<string, unknown> = { id: `ix-${randomBytes(6).toString("hex")}`, ...values };
  for (const col of cols) {
    if (col.c in row || col.n !== "NO" || col.d !== null) continue;
    const t = String(col.t);
    row[col.c] = t === "enum" ? /'([^']*)'/.exec(String(col.ct))![1]
      : ["int", "bigint", "smallint", "tinyint", "decimal", "double", "float"].includes(t) ? 1
      : t === "date" ? "2030-01-01" : t === "datetime" ? "2030-01-01 00:00:00" : t === "json" ? "{}"
      : t.endsWith("blob") ? Buffer.alloc(0) : "x";
  }
  const names = Object.keys(row);
  const params = names.map((name) => (row[name] !== null && typeof row[name] === "object" && !Buffer.isBuffer(row[name]) ? JSON.stringify(row[name]) : row[name]));
  await raw.query(`INSERT INTO \`${table}\` (${names.map((n) => `\`${n}\``).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, params);
}

type Step = [values: Record<string, unknown>, outcome: "ok" | "dup"];
const vector = Array.from({ length: 128 }, () => 0.5);
const uniqueSpecs: [index: string, table: string, common: Record<string, unknown>, steps: Step[]][] = [
  ["late_pending_day", "LateAdjustment", { employeeId: "ix-e", date: "2030-01-02", requestedMinutes: 5, approvedMinutes: 0 },
    [[{ status: "PENDING" }, "ok"], [{ status: "PENDING" }, "dup"], [{ status: "APPROVED" }, "ok"], [{ status: "APPROVED" }, "ok"]]],
  ["single_open_pass", "GatePass", { employeeId: "ix-e" },
    [[{ status: "PENDING", date: "2030-01-02" }, "ok"], [{ status: "APPROVED", date: "2030-01-03" }, "dup"], [{ status: "PENDING", returnAt: "2030-01-02 10:00:00" }, "ok"], [{ status: "REJECTED" }, "ok"], [{ status: "REJECTED" }, "ok"]]],
  ["exit_case_once", "ExitCase", { employeeId: "ix-e", lastDay: "2030-01-31" },
    [[{ status: "PENDING" }, "ok"], [{ status: "PAID" }, "dup"], [{ status: "REJECTED" }, "ok"], [{ status: "REJECTED" }, "ok"]]],
  ["one_policy_start", "CompensationPolicy", { employeeId: "ix-e", date: "2030-01-01", expires: "2030-02-01" },
    [[{ status: "PENDING" }, "ok"], [{ status: "APPROVED" }, "dup"], [{ status: "REJECTED" }, "ok"], [{ status: "REJECTED" }, "ok"]]],
  ["face_one_active", "FaceTemplate", { employeeId: "ix-e", vector },
    [[{ status: "ACTIVE", templateId: "t1" }, "ok"], [{ status: "ACTIVE", templateId: "t2" }, "dup"], [{ status: "REVOKED", templateId: "t3" }, "ok"], [{ status: "REVOKED", templateId: "t4" }, "ok"]]],
  ["ApprovalRequest_one_pending", "ApprovalRequest", { companyId: "ix-c", entityType: "LEAVE", entityId: "lr-1" },
    [[{ status: "PENDING" }, "ok"], [{ status: "PENDING" }, "dup"], [{ status: "APPROVED" }, "ok"], [{ status: "APPROVED" }, "ok"]]],
  ["Separation_one_open", "Separation", { employeeId: "ix-e" },
    [[{ stage: "REQUESTED" }, "ok"], [{ stage: "NOTICE" }, "dup"], [{ stage: "RELIEVED" }, "ok"], [{ stage: "WITHDRAWN" }, "ok"]]],
  ["AttendancePeriod_company_month", "AttendancePeriod", { companyId: "ix-c", month: "2030-01" },
    [[{ locationId: null }, "ok"], [{ locationId: null }, "dup"], [{ locationId: "ix-l1" }, "ok"]]],
  ["AttendancePeriod_plant_month", "AttendancePeriod", { companyId: "ix-c", month: "2030-02" },
    [[{ locationId: "ix-l1" }, "ok"], [{ locationId: "ix-l1" }, "dup"], [{ locationId: "ix-l2" }, "ok"], [{ locationId: null }, "ok"]]],
  ["SalaryIncrement_one_open", "SalaryIncrement", { employeeId: "ix-e", effectiveFrom: "2030-01-01" },
    [[{ status: "PENDING" }, "ok"], [{ status: "APPROVED" }, "dup"], [{ status: "REJECTED" }, "ok"], [{ status: "APPLIED" }, "ok"]]],
  ["SalaryHold_one_live", "SalaryHold", { employeeId: "ix-e", month: "2030-01" },
    [[{ status: "PENDING" }, "ok"], [{ status: "HELD" }, "dup"], [{ status: "RELEASE_PENDING" }, "dup"], [{ status: "RELEASED" }, "ok"], [{ status: "RELEASED" }, "ok"]]],
  ["BenefitEnrolment_one_live", "BenefitEnrolment", { planId: "ix-p", employeeId: "ix-e" },
    [[{ status: "PENDING" }, "ok"], [{ status: "ACTIVE" }, "dup"], [{ status: "ENDED" }, "ok"], [{ status: "ENDED" }, "ok"]]],
  ["StatutoryFiling_one_current", "StatutoryFiling", { companyId: "ix-c", kind: "PF_ECR", period: "2030-01" },
    [[{ state: null, status: "GENERATED" }, "ok"], [{ state: null, status: "FILED" }, "dup"], [{ state: "MH", status: "GENERATED" }, "ok"], [{ state: "MH", status: "PAID" }, "dup"], [{ state: null, status: "SUPERSEDED" }, "ok"], [{ state: null, status: "SUPERSEDED" }, "ok"]]],
  ["Appraisal_one_per_cycle", "Appraisal", { employeeId: "ix-e" },
    [[{ cycleId: "ix-cy" }, "ok"], [{ cycleId: "ix-cy" }, "dup"], [{ cycleId: null }, "ok"], [{ cycleId: null }, "ok"]]],
  ["Offer_one_live", "Offer", { applicationId: "ix-a" },
    [[{ status: "DRAFT" }, "ok"], [{ status: "SENT" }, "dup"], [{ status: "DECLINED" }, "ok"], [{ status: "DECLINED" }, "ok"]]],
  ["TrainingCertificate_one_current", "TrainingCertificate", { employeeId: "ix-e", programId: "ix-p" },
    [[{ supersededAt: null }, "ok"], [{ supersededAt: null }, "dup"], [{ supersededAt: "2030-01-01 00:00:00" }, "ok"], [{ supersededAt: "2030-02-01 00:00:00" }, "ok"]]],
  ["AssetRecovery_one_open", "AssetRecovery", { conditionFactor: 1 },
    [[{ assignmentId: "ix-as", status: "PENDING" }, "ok"], [{ assignmentId: "ix-as", status: "APPROVED" }, "dup"], [{ assignmentId: "ix-as", status: "RECOVERED" }, "ok"], [{ assignmentId: null, status: "PENDING" }, "ok"], [{ assignmentId: null, status: "PENDING" }, "ok"]]],
  ["DisciplinaryAppeal_one_pending", "DisciplinaryAppeal", { caseId: "ix-cs" },
    [[{ status: "PENDING" }, "ok"], [{ status: "PENDING" }, "dup"], [{ status: "DECIDED" }, "ok"], [{ status: "DECIDED" }, "ok"]]],
  ["ScheduledJobRun_one_running", "ScheduledJobRun", { job: "ix-job" },
    [[{ companyId: null, status: "RUNNING" }, "ok"], [{ companyId: null, status: "RUNNING" }, "dup"], [{ companyId: "ix-c", status: "RUNNING" }, "ok"], [{ companyId: "ix-c", status: "RUNNING" }, "dup"], [{ companyId: null, status: "SUCCESS" }, "ok"], [{ companyId: null, status: "SUCCESS" }, "ok"]]],
  ["FineRecovery_case_exit_key", "FineRecovery", { caseId: "ix-cs", amount: 5 },
    [[{ exitCaseId: "ix-x", payslipId: null }, "ok"], [{ exitCaseId: "ix-x", payslipId: null }, "dup"], [{ exitCaseId: null, payslipId: "ix-p1" }, "ok"], [{ exitCaseId: null, payslipId: "ix-p2" }, "ok"]]],
];

describe("functional unique indexes (PostgreSQL partial unique indexes)", () => {
  beforeAll(async () => {
    // Index behaviour only: parents are not needed for these rows.
    await raw.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
  });
  afterAll(async () => {
    await raw.query("SET SESSION FOREIGN_KEY_CHECKS = 1");
  });

  it("exist under their PostgreSQL names", async () => {
    const names = [...uniqueSpecs.map(([index]) => index), "active_worker_month"];
    const [rows] = await raw.query<mysql.RowDataPacket[]>(
      "SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0 AND INDEX_NAME IN (?)", [names],
    );
    expect(rows.map((r) => r.i).sort()).toEqual([...names].sort());
  });

  for (const [index, table, common, steps] of uniqueSpecs) {
    it(`${index} allows only one row inside its predicate`, async () => {
      for (const [values, outcome] of steps) {
        const write = insertRow(table, { ...common, ...values });
        if (outcome === "ok") await write;
        else {
          const error = await refusal(write);
          expect((error as { errno?: number }).errno).toBe(1062);
          expect(String((error as Error).message)).toContain(index);
        }
      }
    });
  }

  it("active_worker_month allows one active roster row per worker and month", async () => {
    const data = { contractorId: ids.k1, name: "W", employeeId: ids.e1, date: day("2031-01-01") };
    await db.contractorWorker.create({ data });
    const error = await refusal(db.contractorWorker.create({ data }));
    expect(String((error as Error).message)).toContain("active_worker_month");
    expect(await databaseErrorResponse(error)?.json()).toEqual({ error: "That employeeId / date already exists" });
    await db.contractorWorker.create({ data: { ...data, isActive: false } });
    await db.contractorWorker.create({ data: { ...data, isActive: false } });
  });
});

describe("CHECK constraints", () => {
  it("enforces native checks (errno 3819 → 400)", async () => {
    await expectRefused(db.cashEntry.create({ data: { companyId: ids.c1, voucher: "V0", date: day("2026-01-02"), amount: 0, category: "x", purpose: "y", createdBy: "u" } }), /Check constraint 'CashEntry_amount_check' is violated/, 400);
    await expectRefused(db.faceTemplate.create({ data: { companyId: ids.c1, employeeId: ids.e1, templateId: "short", vector: [0.1, 0.2], enrolledBy: "u" } }), /face_vector_size/, 400);
    await db.faceTemplate.create({ data: { companyId: ids.c1, employeeId: ids.e1, templateId: "full", vector, enrolledBy: "u" } });
    await expectRefused(db.employee.update({ where: { id: ids.e1 }, data: { skillCategory: "EXPERT" } }), /Employee_skillCategory_known/, 400);
  });

  it("emulates the checks MySQL cannot declare on foreign-key columns", async () => {
    await raw.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
    try {
      for (const [table, values, name] of [
        ["AdvanceDue", { advanceId: "ix-adv", employeeId: "ix-e", date: "2030-03-01", amount: 1, runId: "ix-run", settlementId: "ix-exit" }, "advance_one_destination"],
        ["Document", { ownerKind: "EMPLOYEE", employeeId: null, name: "n", fileUrl: "u" }, "Document_employee_owner"],
        ["FineRecovery", { caseId: "ix-cs2", amount: 1, payslipId: null, exitCaseId: null }, "FineRecovery_one_target"],
        ["FineRecovery", { caseId: "ix-cs3", amount: 1, payslipId: "ix-p", exitCaseId: "ix-x" }, "FineRecovery_one_target"],
      ] as const) {
        const error = await refusal(insertRow(table, values));
        expect((error as { errno?: number }).errno, name).toBe(3819);
        expect(String((error as Error).message)).toBe(`Check constraint '${name}' is violated.`);
        expect(databaseErrorResponse(error)?.status).toBe(400);
      }
      await insertRow("Document", { ownerKind: "CANDIDATE", employeeId: null, name: "n", fileUrl: "u" });
      await insertRow("AdvanceDue", { advanceId: "ix-adv", employeeId: "ix-e", date: "2030-04-01", amount: 1, runId: "ix-run", settlementId: null });
    } finally {
      await raw.query("SET SESSION FOREIGN_KEY_CHECKS = 1");
    }
  });
});
