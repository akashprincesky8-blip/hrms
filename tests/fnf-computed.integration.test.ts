import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Computed full & final against a real embedded PostgreSQL: the preview's
 * computed figures and working (unpaid salary, leave encashment, notice
 * recovery / pay, gratuity, held salaries, advances), reasons for overrides,
 * FNF encashment rows and the leave balance through review and payment.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "preparer", employeeId: "actor" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as settle } from "../src/app/api/settlements/route";
import { GET as preview } from "../src/app/api/settlements/preview/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const d = (day: string) => new Date(`${day}T00:00:00.000Z`);
const exit = (input: object) => settle(send("POST", "/api/settlements", input), undefined);
const look = (code: string) => preview(new Request(`http://localhost/api/settlements/preview?code=${code}`), undefined);
const base = { action: "prepare", receiver: "R", pendingWork: "None", assets: "Returned", access: "Revoked", clearance: "HR-1", arrears: 0, overtime: 0, bonus: 0, other: 0, deductions: 0, gratuityBasis: "Payment of Gratuity Act" };

describe("computed full and final settlement", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  const year = 2024;
  const balance = (employeeId: string) => shared.db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: "lt-el", year } } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-fnf-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    // Defaults: encashment on basic + DA / 26 working days; notice on gross / calendar days.
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26 } } });
    const person = (id: string, extra: Record<string, unknown>) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2015-01-01"), baseSalary: 26000, ...extra });
    await db.employee.createMany({ data: [
      person("a", { status: "EXITED", dateOfLeaving: d("2024-03-20") }),
      person("b", { status: "EXITED", dateOfJoining: d("2023-01-01"), dateOfLeaving: d("2024-03-10") }),
      person("r", {}), person("actor", {}),
    ] });
    const structure = await db.salaryStructure.create({ data: { companyId: "c", name: "Staff", componentsJson: [{ code: "DA", name: "Dearness allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 10 }, { code: "HRA", name: "House rent", type: "EARNING", calcType: "FIXED", value: 4000 }] } });
    await db.employeeSalary.create({ data: { employeeId: "a", structureId: structure.id, basicAmount: 26000, effectiveFrom: d("2015-01-01") } });
    await db.leaveType.createMany({ data: [
      { id: "lt-el", companyId: "c", name: "Earned Leave", code: "EL", annualQuota: 15, isEncashable: true },
      { id: "lt-cl", companyId: "c", name: "Casual Leave", code: "CL", annualQuota: 12 },
    ] });
    await db.leaveBalance.create({ data: { employeeId: "a", leaveTypeId: "lt-el", year, entitled: 15, used: 3 } });

    // A resigned with 8 days of notice short (30 from 1 March, relieved 20 March, 2 waived).
    // B was terminated with 20 days of notice unserved (payment in lieu).
    await db.separation.createMany({ data: [
      { companyId: "c", employeeId: "a", type: "RESIGNATION", stage: "RELIEVED", reason: "Moving", requestedOn: d("2024-03-01"), noticeDays: 30, noticeStart: d("2024-03-01"), actualLastDay: d("2024-03-20"), noticeWaivedDays: 2, createdById: "x" },
      { companyId: "c", employeeId: "b", type: "TERMINATION", stage: "RELIEVED", reason: "Restructuring", requestedOn: d("2024-03-01"), noticeDays: 30, noticeStart: d("2024-03-01"), actualLastDay: d("2024-03-10"), createdById: "x" },
    ] });

    // B's last-month attendance (recorded before payroll locks the month): five days present and a half day.
    await db.attendanceRecord.createMany({ data: [
      ...["01", "02", "04", "05", "07"].map((day) => ({ companyId: "c", employeeId: "b", date: d(`2024-03-${day}`), status: "PRESENT" as const })),
      { companyId: "c", employeeId: "b", date: d("2024-03-08"), status: "HALF_DAY" as const },
      { companyId: "c", employeeId: "b", date: d("2024-03-09"), status: "ABSENT" as const },
    ] });
    // Feb and March payroll paid for A; Feb's salary is held for A. B has no March payslip.
    const run = (month: string) => db.payrollRun.create({ data: { companyId: "c", month, status: "LOCKED", processedById: "p", approvedById: "q", approvedAt: d("2024-04-01"), paidAt: d("2024-04-02"), paymentReference: `NEFT-${month}` } });
    const slip = (runId: string, employeeId: string, netPay: number) => db.payslip.create({ data: { payrollRunId: runId, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: netPay, totalDeductions: 0, netPay, componentsJson: { lines: [] } } });
    const feb = await run("2024-02"), march = await run("2024-03");
    const febSlip = await slip(feb.id, "a", 30000);
    await slip(march.id, "a", 20000);
    await db.salaryHold.create({ data: { companyId: "c", employeeId: "a", month: "2024-02", payslipId: febSlip.id, reason: "Pending clearance", status: "HELD", requestedById: "x" } });
    const advance = await db.salaryAdvance.create({ data: { employeeId: "a", reason: "Medical", amount: 500, paidAt: d("2024-01-10"), status: "APPROVED" } });
    await db.advanceDue.create({ data: { employeeId: "a", advanceId: advance.id, date: d("2024-04-01"), amount: 500 } });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("previews every computed figure with its working and keeps the gratuity fields", async () => {
    const res = await look("A");
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ eligible: true, amount: 148500, basicMonthly: 26000, dearnessAllowanceMonthly: 2600, wageSource: "EMPLOYEE_SALARY" });
    const c = body.computed;
    expect(c.wages).toMatchObject({ basic: 26000, dearnessAllowance: 2600, gross: 32600 });
    expect(c.fields.salary).toMatchObject({ amount: 0 });
    expect(c.fields.salary.working).toMatch(/2024-03 payslip \(paid\) covers/);
    expect(c.fields.leave).toMatchObject({ amount: 13200, lines: [expect.objectContaining({ code: "EL", days: 12, ratePerDay: 1100, amount: 13200 })] });
    expect(c.fields.leave.working).toBe("EL: basic + DA INR 28600.00 / 26 working days = INR 1100.00 a day x 12 day(s) = INR 13200.00");
    // Gross 32600 / 31 calendar days (March) = 1051.61 x 8 short.
    expect(c.fields.notice).toMatchObject({ amount: 8412.88, shortfallDays: 8, ratePerDay: 1051.61 });
    expect(c.fields.notice.working).toMatch(/notice 30 day\(s\), waived 2, shortfall 8/);
    expect(c.fields.noticePay.amount).toBe(0);
    expect(c.fields.gratuity.amount).toBe(148500);
    expect(c.heldSalaries).toMatchObject({ total: 30000, rows: [expect.objectContaining({ month: "2024-02", status: "HELD", netPay: 30000 })] });
    expect(c.heldSalaries.working).toMatch(/released via approval/);
    expect(c.advance).toMatchObject({ amount: 500, count: 1 });
    expect(c.proposedNet).toBe(152787.12); // 13200 + 148500 - 8412.88 - 500
    expect(c).not.toHaveProperty("assetRecovery");
    // Held salaries are listed, never released by the preview.
    expect((await shared.db.salaryHold.findFirstOrThrow({ where: { employeeId: "a" } })).status).toBe("HELD");
  });

  it("estimates unpaid salary and notice pay for a terminated employee without a final payslip", async () => {
    const c = (await (await look("B")).json()).computed;
    // Baseline 26000 / 26 = 1000 a day; 5 present + 0.5 half day.
    expect(c.fields.salary).toMatchObject({ amount: 5500, days: 5.5, ratePerDay: 1000, payslipId: null });
    expect(c.fields.salary.working).toMatch(/No 2024-03 payslip/);
    expect(c.fields.notice.amount).toBe(0);
    expect(c.fields.noticePay).toMatchObject({ amount: 16774.2, shortfallDays: 20, ratePerDay: 838.71 });
    expect(c.fields.leave).toMatchObject({ amount: 15000, lines: [expect.objectContaining({ days: 15, ratePerDay: 1000 })] }); // no DA on baseSalary
    expect(c.fields.gratuity.amount).toBe(0);
    // The final-month payroll is still required before preparing.
    const refused = await exit({ ...base, code: "B", leave: 15000, notice: 0, noticePay: 16774.2, gratuity: 0 });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/final-month/);
  });

  it("needs a reason to change a computed figure and stores it with the computed values", async () => {
    const entered = { ...base, code: "A", leave: 12000, notice: 8412.88, gratuity: 148500 };
    const refused = await exit(entered);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/reason for changing the computed leave encashment \(computed INR 13200\.00\)/);
    expect(await shared.db.exitCase.count()).toBe(0);
    const res = await exit({ ...entered, reasons: { leave: "One day availed after the last working day is forfeited" } });
    expect(res.status, await res.clone().text()).toBe(200);
    const row = await shared.db.exitCase.findFirstOrThrow({ where: { employeeId: "a" } });
    expect(Number(row.net)).toBe(151587.12); // 12000 + 148500 - 8412.88 - 500
    expect(row.breakdown).toMatchObject({
      leave: 12000, notice: 8412.88, advance: 500,
      computed: { salary: 0, leave: 13200, notice: 8412.88, noticePay: 0, gratuity: 148500 },
      overrideReasons: { leave: "One day availed after the last working day is forfeited" },
      heldSalaryToRelease: 30000, heldSalaryMonths: "2024-02",
    });
    // The encashable balance is reserved by an FNF encashment linked to the settlement.
    const enc = await shared.db.leaveEncashment.findFirstOrThrow({ where: { exitCaseId: row.id } });
    expect(enc).toMatchObject({ context: "FNF", status: "PENDING", employeeId: "a", leaveTypeId: "lt-el" });
    expect([Number(enc.days), Number(enc.amount)]).toEqual([12, 13200]);
    expect(Number((await balance("a")).pending)).toBe(12);
  });

  it("debits the balance on approval and applies the FNF encashment when paid", async () => {
    const row = await shared.db.exitCase.findFirstOrThrow({ where: { employeeId: "a" } });
    shared.role = "ADMIN"; shared.sub = "reviewer";
    expect((await exit({ action: "review", id: row.id, approve: true, note: "Verified" })).status).toBe(200);
    expect((await shared.db.leaveEncashment.findFirstOrThrow({ where: { exitCaseId: row.id } })).status).toBe("APPROVED");
    const b = await balance("a");
    expect([Number(b.used), Number(b.pending)]).toEqual([15, 0]);
    expect((await exit({ action: "pay", id: row.id, reference: "NEFT-FNF", paidOn: "2024-04-05" })).status).toBe(200);
    expect((await shared.db.leaveEncashment.findFirstOrThrow({ where: { exitCaseId: row.id } })).status).toBe("APPLIED");
    expect((await shared.db.separation.findFirstOrThrow({ where: { employeeId: "a" } })).stage).toBe("CLOSED");
    expect((await shared.db.salaryHold.findFirstOrThrow({ where: { employeeId: "a" } })).status).toBe("HELD");
  });

  it("pays notice in lieu and releases reserved leave when the settlement is rejected", async () => {
    shared.role = "HR"; shared.sub = "preparer";
    const run = await shared.db.payrollRun.findFirstOrThrow({ where: { month: "2024-03" } });
    await shared.db.payslip.create({ data: { payrollRunId: run.id, employeeId: "b", workedDays: 6, paidDays: 6, lopDays: 0, grossEarnings: 5500, totalDeductions: 0, netPay: 5500, componentsJson: { lines: [] } } });
    const c = (await (await look("B")).json()).computed;
    expect(c.fields.salary.amount).toBe(0); // covered by the payslip now
    const res = await exit({ ...base, code: "B", leave: 15000, notice: 0, noticePay: 16774.2, gratuity: 0 });
    expect(res.status, await res.clone().text()).toBe(200);
    const row = await shared.db.exitCase.findFirstOrThrow({ where: { employeeId: "b" } });
    expect(Number(row.net)).toBe(31774.2);
    expect(row.breakdown).toMatchObject({ noticePay: 16774.2, computed: { noticePay: 16774.2, leave: 15000 } });
    expect(row.breakdown).not.toHaveProperty("overrideReasons");
    expect(Number((await balance("b")).pending)).toBe(15);
    shared.role = "ADMIN"; shared.sub = "reviewer";
    expect((await exit({ action: "review", id: row.id, approve: false, note: "Recheck notice" })).status).toBe(200);
    expect((await shared.db.leaveEncashment.findFirstOrThrow({ where: { exitCaseId: row.id } })).status).toBe("REJECTED");
    const b = await balance("b");
    expect([Number(b.used), Number(b.pending)]).toEqual([0, 0]);
  });
});
