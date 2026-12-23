import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// The attendance lock workflow against the real migrations (including the
// lock trigger) on a throwaway embedded PostgreSQL; never the developer's database.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import "../src/lib/handlers/attendance-lock";
import { decideApproval, cancelApproval, type ApprovalSession } from "../src/lib/approvals";
import { payrollLockBlock } from "../src/lib/attendance-lock";
import { DEFAULT_LATE_RULES, DEFAULT_OT_RULES, DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { GET as view, POST as act } from "../src/app/api/attendance/lock/route";
import { POST as runPayroll } from "../src/app/api/payroll/run/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const ADMIN2: Who = { sub: "u-admin2", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HEAD: Who = { sub: "u-head", role: "EMPLOYEE", employeeId: "e-head" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-p1" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };

const d = (day: string) => new Date(day);

describe("attendance lock workflow (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  const get = async (who: Who, month: string, locationId?: string) => {
    actAs(who);
    const response = await view(send("GET", `/api/attendance/lock?month=${month}${locationId ? `&locationId=${locationId}` : ""}`), undefined);
    return { status: response.status, body: await response.json() };
  };
  const post = async (who: Who, body: Record<string, unknown>) => {
    actAs(who);
    const response = await act(send("POST", "/api/attendance/lock", body), undefined);
    return { status: response.status, body: await response.json() };
  };
  const period = (month: string, locationId: string | null = null) => db.attendancePeriod.findFirstOrThrow({ where: { companyId: "c", month, locationId } });
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  /** Every department signs off: heads/managers for theirs, HR on behalf for people without a department. */
  const signAll = async (month: string, locationId: string | null) => {
    const { body } = await get(HR, month, locationId ?? undefined);
    for (const dept of body.departments as { id: string | null }[]) {
      const who = dept.id === "d-prod" ? HEAD : dept.id === "d-qa" ? MGR : HR;
      const result = await post(who, { action: "verify", month, locationId, departmentId: dept.id, note: who === HR ? "Signed by HR for staff without a department" : undefined });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    }
  };
  const lockThrough = async (month: string, locationId: string | null) => {
    expect((await post(HR, { action: "prepare", month, locationId })).status).toBe(200);
    await signAll(month, locationId);
    const requested = await post(HR, { action: "request-lock", month, locationId });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    await decide(ADMIN, requested.body.approval.id, "APPROVE");
  };

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-attendance-lock-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true /* we delete the temp dir ourselves, with retries */, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }, { id: "plant-x", companyId: "c2", name: "Plant X" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-head", "EMPLOYEE"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    await db.department.createMany({ data: [{ id: "d-prod", companyId: "c", name: "Production", code: "PROD", headEmployeeId: "e-head" }, { id: "d-qa", companyId: "c", name: "Quality", code: "QA" }] });
    const employee = (id: string, userId: string | null, departmentId: string | null, locationId: string | null, managerId: string | null = null, companyId = "c") =>
      ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), userId, departmentId, locationId, managerId });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", "d-qa", "plant-a") });
    await db.employee.createMany({ data: [
      employee("e-head", "u-head", "d-prod", "plant-a"), employee("e-p1", "u-emp", "d-prod", "plant-a"), employee("e-q1", null, "d-qa", "plant-a", "e-mgr"),
      employee("e-hr", "u-hr", null, "plant-a"), employee("e-b1", null, "d-prod", "plant-b"), employee("e-x", null, null, "plant-x", null, "c2"),
    ] });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("refuses to prepare while exceptions remain, and only for HR/ADMIN after the month ended", async () => {
    await db.attendanceRecord.create({ data: { id: "a-open", companyId: "c", employeeId: "e-p1", date: d("2025-01-10"), status: "PRESENT", checkInAt: d("2025-01-10T03:30:00Z") } });
    await db.regularizationRequest.create({ data: { id: "reg", employeeId: "e-q1", date: d("2025-01-11"), checkInAt: d("2025-01-11T03:30:00Z"), checkOutAt: d("2025-01-11T12:30:00Z"), reason: "Forgot to punch" } });
    await db.overtimeLog.create({ data: { id: "ot", companyId: "c", employeeId: "e-b1", date: d("2025-01-12"), status: "PENDING", actualMinutes: 90 } });
    await db.gatePass.create({ data: { id: "gp", employeeId: "e-p1", date: d("2025-01-10"), kind: "OFFICIAL", destination: "Bank", reason: "Errand", expectedAt: d("2025-01-10T08:00:00Z"), status: "APPROVED", exitAt: d("2025-01-10T07:00:00Z") } });

    expect((await post(EMP, { action: "prepare", month: "2025-01" })).status).toBe(403);
    expect((await post(HR, { action: "prepare", month: "2099-01" })).status).toBe(400);

    const refused = await post(HR, { action: "prepare", month: "2025-01" });
    expect(refused.status).toBe(409);
    expect(refused.body.exceptions.counts).toMatchObject({ INCOMPLETE_PUNCH: 1, REGULARIZATION: 1, OVERTIME: 1, GATE_PASS: 1 });
    expect(refused.body.exceptions.items.map((i: { kind: string }) => i.kind).sort()).toEqual(["GATE_PASS", "INCOMPLETE_PUNCH", "OVERTIME", "REGULARIZATION"]);
    expect(await db.attendancePeriod.count()).toBe(0);
    const before = await get(HR, "2025-01");
    expect(before.body.status).toBe("OPEN");
    expect(before.body.exceptions.total).toBe(4);
    expect(before.body.can.prepare).toBe(true);

    // A plant-scoped check only sees that plant: Plant B has just the overtime.
    expect((await get(HR, "2025-01", "plant-b")).body.exceptions.counts).toMatchObject({ OVERTIME: 1, INCOMPLETE_PUNCH: 0 });

    await db.attendanceRecord.update({ where: { id: "a-open" }, data: { checkOutAt: d("2025-01-10T12:30:00Z"), workedMinutes: 540 } });
    await db.gatePass.update({ where: { id: "gp" }, data: { returnAt: d("2025-01-10T07:45:00Z") } });
    await db.regularizationRequest.update({ where: { id: "reg" }, data: { status: "REJECTED" } });
    await db.overtimeLog.update({ where: { id: "ot" }, data: { status: "APPROVED" } });

    const prepared = await post(HR, { action: "prepare", month: "2025-01" });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    expect(prepared.body.period.status).toBe("HR_PREPARED");
    expect((await post(HR, { action: "prepare", month: "2025-01" })).status).toBe(409);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "ATTENDANCE_PERIOD_PREPARED" } });
    expect(audit.metaJson).toMatchObject({ from: "OPEN", to: "HR_PREPARED", month: "2025-01" });
  });

  it("collects one sign-off per department from its head, a manager of its team, or HR on behalf", async () => {
    const asHr = await get(HR, "2025-01");
    expect(asHr.body.departments.map((x: { id: string | null }) => x.id)).toEqual(["d-prod", "d-qa", null]);
    // The head sees only the department they sign.
    const asHead = await get(HEAD, "2025-01");
    expect(asHead.status).toBe(200);
    expect(asHead.body.departments.map((x: { id: string }) => x.id)).toEqual(["d-prod"]);
    expect((await get(EMP, "2025-01")).status).toBe(403);

    expect((await post(EMP, { action: "verify", month: "2025-01", departmentId: "d-prod" })).status).toBe(403);
    expect((await post(HEAD, { action: "verify", month: "2025-01", departmentId: "d-qa" })).status).toBe(403);
    expect((await post(HR, { action: "request-lock", month: "2025-01" })).status).toBe(409);

    expect((await post(HEAD, { action: "verify", month: "2025-01", departmentId: "d-prod" })).status).toBe(200);
    expect((await post(HEAD, { action: "verify", month: "2025-01", departmentId: "d-prod" })).status).toBe(409);
    expect((await post(MGR, { action: "verify", month: "2025-01", departmentId: "d-qa" })).status).toBe(200);
    expect((await period("2025-01")).status).toBe("HR_PREPARED");
    // HR signing for people without a department must say why.
    expect((await post(HR, { action: "verify", month: "2025-01", departmentId: null })).status).toBe(400);
    const last = await post(HR, { action: "verify", month: "2025-01", departmentId: null, note: "No department: checked by HR" });
    expect(last.status).toBe(200);
    expect(last.body.period.status).toBe("DEPT_VERIFIED");
    expect((await post(HR, { action: "verify", month: "2025-01", departmentId: "d-prod" })).status).toBe(409);

    const events = await db.attendancePeriodEvent.findMany({ where: { periodId: last.body.period.id, action: "VERIFIED" }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => [e.userId, e.departmentId]).sort()).toEqual([["u-head", "d-prod"], ["u-hr", null], ["u-mgr", "d-qa"]]);
  });

  it("locks through the ATTENDANCE_LOCK approval; a rejection returns to DEPT_VERIFIED", async () => {
    const first = await post(HR, { action: "request-lock", month: "2025-01" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.period.status).toBe("LOCK_REQUESTED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: first.body.approval.id } })).module).toBe("ATTENDANCE_LOCK");
    expect((await post(HR, { action: "request-lock", month: "2025-01" })).status).toBe(409);

    await decide(ADMIN, first.body.approval.id, "REJECT", "Recheck the night shift");
    expect((await period("2025-01")).status).toBe("DEPT_VERIFIED");

    const second = await post(HR, { action: "request-lock", month: "2025-01" });
    expect(second.status).toBe(200);
    await db.$transaction((tx) => cancelApproval(tx, { requestId: second.body.approval.id, session: sessionOf(HR), reason: "Sent too early" }));
    expect((await period("2025-01")).status).toBe("DEPT_VERIFIED");

    const third = await post(HR, { action: "request-lock", month: "2025-01" });
    await decide(ADMIN2, third.body.approval.id, "APPROVE");
    const locked = await period("2025-01");
    expect(locked).toMatchObject({ status: "LOCKED", lockedById: "u-admin2", approvalRequestId: third.body.approval.id });
    expect(locked.lockedAt).toBeInstanceOf(Date);

    const page = await get(HR, "2025-01");
    expect(page.body.approval).toMatchObject({ status: "APPROVED", link: `/approvals?id=${third.body.approval.id}` });
    expect(page.body.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["PREPARED", "LOCK_REJECTED", "LOCK_CANCELLED", "LOCKED"]));
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "ATTENDANCE_PERIOD_LOCKED" } });
    expect(audit.metaJson).toMatchObject({ from: "LOCK_REQUESTED", to: "LOCKED" });
  });

  it("makes the locked month read-only in the database, except payroll's own writes", async () => {
    const locked = /Attendance for 2025-01 is locked/;
    await expect(db.attendanceRecord.update({ where: { id: "a-open" }, data: { notes: "changed" } })).rejects.toThrow(locked);
    await expect(db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-01-15"), status: "PRESENT" } })).rejects.toThrow(locked);
    await expect(db.attendanceRecord.delete({ where: { id: "a-open" } })).rejects.toThrow(locked);
    await expect(db.regularizationRequest.update({ where: { id: "reg" }, data: { reviewNote: "late note" } })).rejects.toThrow(locked);
    await expect(db.lateAdjustment.create({ data: { employeeId: "e-p1", date: d("2025-01-10"), requestedMinutes: 10, reason: "Traffic" } })).rejects.toThrow(locked);
    await expect(db.attendanceCorrection.create({ data: { companyId: "c", employeeId: "e-p1", date: d("2025-01-10"), afterJson: {}, reason: "Fix", correctedById: "u-hr" } })).rejects.toThrow(locked);
    // Moving a row out of (or into) the locked month is refused too.
    await db.attendanceRecord.create({ data: { id: "a-feb", companyId: "c", employeeId: "e-p1", date: d("2025-02-03"), status: "PRESENT" } });
    await expect(db.attendanceRecord.update({ where: { id: "a-feb" }, data: { date: d("2025-01-20") } })).rejects.toThrow(locked);

    // Payroll materialises absences inside its own flagged transaction.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hrms.payroll_write', 'on', true)`;
      await tx.attendanceRecord.create({ data: { id: "a-payroll", companyId: "c", employeeId: "e-b1", date: d("2025-01-16"), status: "ABSENT" } });
    });
    expect(await db.attendanceRecord.count({ where: { id: "a-payroll" } })).toBe(1);
    // Another tenant's same month is untouched.
    await db.attendanceRecord.create({ data: { companyId: "c2", employeeId: "e-x", date: d("2025-01-10"), status: "PRESENT" } });
  });

  it("unlocks only with a reason, through ATTENDANCE_UNLOCK, and never over processed payroll", async () => {
    expect((await post(HR, { action: "request-unlock", month: "2025-01", reason: "short" })).status).toBe(400);
    expect((await post(MGR, { action: "request-unlock", month: "2025-01", reason: "Manager wants to unlock this" })).status).toBe(403);

    await db.payrollRun.create({ data: { id: "run-jan", companyId: "c", month: "2025-01", status: "COMPLETED" } });
    const calculated = await post(HR, { action: "request-unlock", month: "2025-01", reason: "Night shift punches were missed" });
    expect(calculated.status).toBe(409);
    expect(calculated.body.error).toMatch(/discard the calculation/);
    await db.payrollRun.update({ where: { id: "run-jan" }, data: { status: "LOCKED", approvedAt: new Date(), approvedById: "u-admin" } });
    expect((await post(HR, { action: "request-unlock", month: "2025-01", reason: "Night shift punches were missed" })).body.error).toMatch(/never be unlocked/);
    expect((await get(HR, "2025-01")).body.can.requestUnlock).toBe(false);
    await db.payrollRun.delete({ where: { id: "run-jan" } });

    const requested = await post(HR, { action: "request-unlock", month: "2025-01", reason: "Night shift punches were missed" });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(requested.body.period.status).toBe("LOCKED");
    expect((await get(HR, "2025-01")).body.pendingUnlock).toBe(true);

    // Payroll calculated while the unlock was waiting: approving is refused and nothing changes.
    await db.payrollRun.create({ data: { id: "run-jan2", companyId: "c", month: "2025-01", status: "COMPLETED" } });
    await expect(decide(ADMIN, requested.body.approval.id, "APPROVE")).rejects.toThrow(/discard the calculation/);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: requested.body.approval.id } })).status).toBe("PENDING");
    expect((await period("2025-01")).status).toBe("LOCKED");
    await db.payrollRun.delete({ where: { id: "run-jan2" } });

    await decide(ADMIN, requested.body.approval.id, "APPROVE");
    const reopened = await period("2025-01");
    expect(reopened).toMatchObject({ status: "HR_PREPARED", unlockCount: 1, lockedAt: null, verificationsJson: [] });
    const event = await db.attendancePeriodEvent.findFirstOrThrow({ where: { periodId: reopened.id, action: "UNLOCK_REQUESTED" } });
    expect(event.reason).toBe("Night shift punches were missed");
    // Editable again.
    await db.attendanceRecord.update({ where: { id: "a-open" }, data: { notes: "corrected after unlock" } });
  });

  it("keeps a month either company-wide or plant by plant, and the plant lock covers only its plant", async () => {
    expect((await post(HR, { action: "prepare", month: "2025-01", locationId: "plant-a" })).body.error).toMatch(/whole company/);

    await lockThrough("2025-02", "plant-a");
    expect((await period("2025-02", "plant-a")).status).toBe("LOCKED");
    const companyWide = await post(HR, { action: "prepare", month: "2025-02" });
    expect(companyWide.status).toBe(409);
    expect(companyWide.body.error).toMatch(/plant by plant/);
    expect((await get(HR, "2025-02")).body.conflict).toMatch(/plant by plant/);

    await expect(db.attendanceRecord.update({ where: { id: "a-feb" }, data: { notes: "x" } })).rejects.toThrow(/Attendance for 2025-02 is locked/);
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-02-04"), status: "PRESENT" } });
  });

  it("requires a locked month for payroll only when the company turns the setting on", async () => {
    expect(await payrollLockBlock(db, "c", "2025-03")).toBeNull();
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: { ...DEFAULT_OT_RULES }, lateRuleJson: { ...DEFAULT_LATE_RULES }, payrollJson: { ...DEFAULT_PAYROLL_RULES }, attendanceLockRequired: true } });

    actAs(HR);
    const none = await runPayroll(send("POST", "/api/payroll/run", { month: "2025-03" }), undefined);
    expect(none.status).toBe(409);
    expect((await none.json()).error).toMatch(/Lock attendance for 2025-03/);
    const reopened = await runPayroll(send("POST", "/api/payroll/run", { month: "2025-01" }), undefined);
    expect((await reopened.json()).error).toMatch(/Prepared by HR/);
    expect(await db.payrollRun.count({ where: { companyId: "c" } })).toBe(0);

    // Plant mode: every plant with employees in the run must be locked.
    expect(await payrollLockBlock(db, "c", "2025-02")).toMatch(/not locked yet: Plant B/);
    await lockThrough("2025-02", "plant-b");
    expect(await payrollLockBlock(db, "c", "2025-02")).toBeNull();
    // An employee without a plant can only be covered by the company-wide lock.
    await db.employee.create({ data: { id: "e-roam", companyId: "c", employeeCode: "E-ROAM", firstName: "Roaming", lastName: "Person", email: "roam@example.test", dateOfJoining: d("2020-01-01") } });
    expect(await payrollLockBlock(db, "c", "2025-02")).toMatch(/have no plant/);
    await db.employee.delete({ where: { id: "e-roam" } });

    // Company-wide mode is satisfied by the company-wide lock alone.
    await signAll("2025-01", null);
    const requested = await post(HR, { action: "request-lock", month: "2025-01" });
    await decide(ADMIN, requested.body.approval.id, "APPROVE");
    expect(await payrollLockBlock(db, "c", "2025-01")).toBeNull();
    const run = await runPayroll(send("POST", "/api/payroll/run", { month: "2025-01" }), undefined);
    expect(String((await run.json()).error ?? "")).not.toMatch(/Lock attendance/);
  });

  it("isolates tenants", async () => {
    const own = await get(OTHER, "2025-01");
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ status: "OPEN", period: null, events: [] });
    expect(own.body.plants.map((p: { id: string }) => p.id)).toEqual(["plant-x"]);
    expect((await get(OTHER, "2025-02", "plant-a")).status).toBe(404);
    expect((await post(OTHER, { action: "prepare", month: "2025-02", locationId: "plant-a" })).status).toBe(404);
    expect((await post(OTHER, { action: "request-unlock", month: "2025-01", reason: "Not my company at all" })).status).toBe(409);
    expect((await period("2025-01")).status).toBe("LOCKED");

    const pending = await post(HR, { action: "request-unlock", month: "2025-02", locationId: "plant-b", reason: "Correct plant B overtime" });
    expect(pending.status).toBe(200);
    await expect(decide(OTHER, pending.body.approval.id, "APPROVE")).rejects.toThrow(/not found/i);
    expect((await period("2025-02", "plant-b")).status).toBe("LOCKED");
  });
});
