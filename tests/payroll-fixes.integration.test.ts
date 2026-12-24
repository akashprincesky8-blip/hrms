import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb, type SqlClient } from "./helpers/test-db";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u", employeeId: "actor" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Employee", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Employee", tokenVersion: 0 }),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll, PATCH as decidePayroll, DELETE as deleteRun } from "../src/app/api/payroll/run/route";
import { POST as settle } from "../src/app/api/settlements/route";
import { GET as preview } from "../src/app/api/settlements/preview/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const d = (day: string) => new Date(day);

// Exercises the audit fixes against the real migrations and period guards:
// recalculating an unapproved run, recovering missed advance dues, and F&F
// for UI-created employees (no EmployeeSalary), one per tenure, negative nets.
describe("payroll and settlement audit fixes", () => {
  let t: TestDb;
  let client: SqlClient;
  let runId = "";

  beforeAll(async () => {
    t = await startTestDb("payroll-fixes");
    client = await t.connect();
    await client.query(`INSERT INTO Company (id,name,code,updatedAt) VALUES ('c','Company','C',now());
      INSERT INTO Employee (id,companyId,employeeCode,firstName,lastName,email,dateOfJoining,baseSalary,status,dateOfLeaving,updatedAt) VALUES
        ('a','c','A','Leaver','One','a@example.test','2015-01-01',26000,'EXITED','2024-03-31',now()),
        ('b','c','B','Borrower','Two','b@example.test','2020-01-01',20000,'ACTIVE',NULL,now()),
        ('r','c','R','Receiver','Three','r@example.test','2020-01-01',20000,'ACTIVE',NULL,now());`);
    shared.db = t.db;
    const db = shared.db;
    // Inputs recorded before payroll: one worked day with overtime, one manual absence.
    await db.attendanceRecord.create({ data: { id: "worked", companyId: "c", employeeId: "a", date: d("2024-03-05"), status: "PRESENT", workedMinutes: 600, checkInAt: d("2024-03-05T03:30:00Z"), checkOutAt: d("2024-03-05T13:30:00Z") } });
    await db.attendanceRecord.create({ data: { id: "manual-absent", companyId: "c", employeeId: "a", date: d("2024-03-06"), status: "ABSENT", createdAt: new Date(Date.now() - 86_400_000) } });
    await db.overtimeLog.create({ data: { id: "ot", companyId: "c", employeeId: "a", date: d("2024-03-05"), status: "APPROVED", actualMinutes: 60, otType: "WEEKDAY" } });
    // January is already approved and recovered its own due; February was never run.
    await db.salaryAdvance.create({ data: { id: "adv-a", employeeId: "a", reason: "Test", amount: 400, status: "APPROVED", paidAt: d("2023-12-20") } });
    await db.payrollRun.create({ data: { id: "jan", companyId: "c", month: "2024-01", status: "DRAFT" } });
    await db.advanceDue.createMany({ data: [
      { id: "due-jan", advanceId: "adv-a", employeeId: "a", date: d("2024-01-01"), amount: 100, runId: "jan" },
      { id: "due-feb", advanceId: "adv-a", employeeId: "a", date: d("2024-02-01"), amount: 100 },
      { id: "due-mar", advanceId: "adv-a", employeeId: "a", date: d("2024-03-01"), amount: 100 },
      { id: "due-apr", advanceId: "adv-a", employeeId: "a", date: d("2024-04-01"), amount: 100 },
    ] });
    await db.payrollRun.update({ where: { id: "jan" }, data: { status: "LOCKED", approvedAt: d("2024-02-02"), approvedById: "x", paidAt: d("2024-02-03"), paymentReference: "JAN" } });
    // B's due cannot fit in a fully absent month: it must be deferred, not block payroll.
    await db.salaryAdvance.create({ data: { id: "adv-b", employeeId: "b", reason: "Test", amount: 50000, status: "APPROVED", paidAt: d("2024-02-20") } });
    await db.advanceDue.create({ data: { id: "due-b", advanceId: "adv-b", employeeId: "b", date: d("2024-03-01"), amount: 50000 } });
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  const calculate = async () => {
    // February was never run, so March runs out of sequence: an administrator override (audit L2).
    shared.role = "ADMIN"; shared.sub = "u";
    const response = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2024-03", force: true, reason: "February payroll was never run" }));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).run as { id: string; totalsJson: { absencesMaterialized: number; advanceDuesDeferred: number } };
  };
  const dueRuns = async () => Object.fromEntries((await shared.db.advanceDue.findMany({ orderBy: { id: "asc" } })).map((due) => [due.id, due.runId]));

  it("recovers missed dues oldest first without double recovery and defers what does not fit", async () => {
    const run = await calculate();
    runId = run.id;
    expect(await dueRuns()).toEqual({ "due-apr": null, "due-b": null, "due-feb": run.id, "due-jan": "jan", "due-mar": run.id });
    const slip = await shared.db.payslip.findFirstOrThrow({ where: { payrollRunId: run.id, employeeId: "a" } });
    expect(slip.componentsJson).toMatchObject({ lines: expect.arrayContaining([expect.objectContaining({ code: "ADVANCE", amount: 200 })]) });
    expect(run.totalsJson.advanceDuesDeferred).toBe(1);
    expect(run.totalsJson.absencesMaterialized).toBeGreaterThan(0);
    expect(await shared.db.overtimeLog.findUniqueOrThrow({ where: { id: "ot" } })).toMatchObject({ payableMinutes: 60, payslipId: slip.id });
  });

  it("discards an unapproved calculation with an audited reason and reverses exactly what it wrote", async () => {
    const before = await shared.db.attendanceRecord.count();
    const path = `/api/payroll/run?id=${runId}`;
    shared.role = "EMPLOYEE";
    expect((await call(deleteRun, send("DELETE", path, { reason: "Attendance was imported late" }))).status).toBe(403);
    shared.role = "HR";
    expect((await call(deleteRun, send("DELETE", path))).status).toBe(400);
    expect((await call(deleteRun, send("DELETE", path, { reason: "short" }))).status).toBe(400);
    const response = await call(deleteRun, send("DELETE", path, { reason: "Attendance was imported late" }));
    expect(response.status, await response.clone().text()).toBe(200);
    const { discarded } = await response.json();
    expect(discarded).toMatchObject({ payslips: 3, advanceDuesReleased: 2, overtimeReleased: 1 });
    expect(await shared.db.payrollRun.findUnique({ where: { id: runId } })).toBeNull();
    expect(await shared.db.payslip.count({ where: { payrollRunId: runId } })).toBe(0);
    expect(await dueRuns()).toEqual({ "due-apr": null, "due-b": null, "due-feb": null, "due-jan": "jan", "due-mar": null });
    expect(await shared.db.overtimeLog.findUniqueOrThrow({ where: { id: "ot" } })).toMatchObject({ payableMinutes: null, payslipId: null, status: "APPROVED" });
    // Only the materialised rows go; recorded attendance stays.
    expect(await shared.db.attendanceRecord.count()).toBe(before - discarded.attendanceRemoved);
    expect((await shared.db.attendanceRecord.findMany({ select: { id: true } })).map((row) => row.id).sort()).toEqual(["manual-absent", "worked"]);
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: "PAYROLL_RUN_DISCARDED", entityId: runId } });
    expect(audit.metaJson).toMatchObject({ month: "2024-03", reason: "Attendance was imported late" });
    // The period is open again: inputs can be corrected and payroll recalculated.
    await shared.db.attendanceRecord.update({ where: { id: "manual-absent" }, data: { notes: "Confirmed absent" } });
    const again = await calculate();
    runId = again.id;
    expect(await dueRuns()).toMatchObject({ "due-feb": again.id, "due-mar": again.id });
  });

  it("discards and recalculates while guarded writers hit the same month, without deadlocks", async () => {
    // Guarded writers hold the period key shared and read PayrollRun FOR SHARE
    // (period-guard triggers); discard and the final payroll transaction take
    // the period key before the run row, so neither side can deadlock: each
    // writer is either blocked by the guard or commits before/after payroll.
    const writers = (label: string) => Array.from({ length: 4 }, (_, i) => shared.db.$transaction(async (tx) => {
      await tx.attendanceRecord.update({ where: { id: "worked" }, data: { notes: `${label} ${i}` } });
      await new Promise((resolve) => setTimeout(resolve, 25));
      return "written";
    }).catch((error: Error) => {
      if (String(error.message).includes("HRMS_PAYROLL_PERIOD_LOCKED")) return "blocked";
      throw error;
    }));
    shared.role = "HR"; shared.sub = "u";
    const [discard, ...outcomes] = await Promise.all([
      call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Concurrent discard check" })),
      ...writers("during discard"),
    ]);
    expect(discard.status, await discard.clone().text()).toBe(200);
    for (const outcome of outcomes) expect(["written", "blocked"]).toContain(outcome);
    expect(await shared.db.payrollRun.findUnique({ where: { id: runId } })).toBeNull();
    const [again, ...during] = await Promise.all([calculate(), ...writers("during calculation")]);
    for (const outcome of during) expect(["written", "blocked"]).toContain(outcome);
    runId = again.id;
    expect(await shared.db.payslip.count({ where: { payrollRunId: runId } })).toBe(3);
    // The calculated month is guarded again.
    expect(await Promise.all(writers("after calculation"))).toEqual(["blocked", "blocked", "blocked", "blocked"]);
  });

  it("keeps approved runs immutable", async () => {
    shared.role = "ADMIN"; shared.sub = "approver";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }))).status).toBe(200);
    shared.role = "HR";
    expect((await call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Trying to discard approved payroll" }))).status).toBe(409);
    shared.role = "ADMIN";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "record-payment", reference: "MAR-BANK" }))).status).toBe(200);
    expect((await call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Trying to discard paid payroll" }))).status).toBe(409);
    expect(await shared.db.payslip.count({ where: { payrollRunId: runId } })).toBe(3);
  });

  it("settles a UI-created employee from baseSalary, records a negative net as recoverable, and allows one settlement per tenure", async () => {
    shared.role = "HR"; shared.sub = "preparer";
    const gratuity = await (await call(preview, new Request("http://localhost/api/settlements/preview?code=A"))).json();
    expect(gratuity).toMatchObject({ basicMonthly: 26000, dearnessAllowanceMonthly: 0, eligible: true, wageSource: "EMPLOYEE_BASE_SALARY" });
    const exit = (input: object) => call(settle, send("POST", "/api/settlements", input));
    const base = { action: "prepare", code: "A", receiver: "R", pendingWork: "None", assets: "Returned", access: "Revoked", clearance: "HR", arrears: 0, leave: 0, overtime: 0, bonus: 0, gratuity: 0, gratuityBasis: "Forfeited by order", other: 0, notice: 5000, deductions: 0 };
    expect((await exit({ ...base, gratuity: gratuity.amount + 1 })).status).toBe(409);
    const prepared = await exit(base);
    expect(prepared.status, await prepared.clone().text()).toBe(200);
    const row = await shared.db.exitCase.findFirstOrThrow({ where: { employeeId: "a" } });
    expect(Number(row.net)).toBe(-5100); // notice 5000 + the April advance due 100
    expect(row.breakdown).toMatchObject({ recoverableFromEmployee: 5100, advance: 100 });
    // Correcting the leaving date must not open a second payout for the same tenure.
    await shared.db.employee.update({ where: { id: "a" }, data: { dateOfLeaving: d("2024-03-30") } });
    expect((await exit({ ...base, notice: 0, gratuity: 1000 })).status).toBe(409);
    await shared.db.employee.update({ where: { id: "a" }, data: { dateOfLeaving: d("2024-03-31") } });
    expect((await exit(base)).status).toBe(409);
    expect(await shared.db.exitCase.count({ where: { employeeId: "a" } })).toBe(1);
    shared.role = "ADMIN"; shared.sub = "reviewer";
    expect((await exit({ action: "review", id: row.id, approve: true, note: "Recover notice shortfall" })).status).toBe(200);
    const pay = await exit({ action: "pay", id: row.id, reference: "NEFT-1", paidOn: "2024-04-05" });
    expect(pay.status).toBe(409);
    expect((await pay.json()).error).toMatch(/recoverable from the employee/i);
    expect((await exit({ action: "recover", id: row.id, reference: "RCPT-9", paidOn: "2024-04-05" })).status).toBe(200);
    expect(await shared.db.exitCase.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "CLOSED", paymentRef: "RCPT-9" });
    expect((await exit({ action: "recover", id: row.id, reference: "RCPT-10", paidOn: "2024-04-05" })).status).toBe(409);
  });
});
