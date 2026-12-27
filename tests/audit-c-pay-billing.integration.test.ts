import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Pay and billing audit fixes (c-pay-billing.md) against the real migrations:
 * C02 structure assignment behind an unpaid month, C04 opening YTD for TDS,
 * C06 expense receipts, C08 Tally tab without a probe, C20 readable errors,
 * C24 supplier invoice date grace, and the payroll run warnings and inputs of
 * C03, C07, C10, C11 and C16.
 *
 * Tally is never contacted: the network functions are mocks that throw if
 * they are reached without being stubbed.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", companyId: "c", employeeId: undefined as string | undefined }));
const tally = vi.hoisted(() => ({
  check: vi.fn(async (endpoint: string): Promise<{ reachable: boolean; address?: string; detail: string }> => { throw new Error(`Tally must not be contacted in tests (${endpoint})`); }),
  post: vi.fn(async () => { throw new Error("Tally must not be contacted in tests"); }),
  companies: vi.fn(async () => ["Test company"] as string[] | null),
  ledgers: vi.fn(async () => [] as string[] | null),
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));
vi.mock("@/lib/tally-client", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/tally-client")>()), checkTallyPort: tally.check, postTallyXml: tally.post }));
vi.mock("@/lib/tally-server", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/tally-server")>()), fetchTallyCompanies: tally.companies, fetchTallyLedgerNames: tally.ledgers }));

import { POST as createStructure } from "../src/app/api/payroll/structures/route";
import { GET as listAssignments, POST as assign } from "../src/app/api/payroll/structures/assign/route";
import { applyDueIncrements, withdrawApprovedIncrement } from "../src/lib/handlers/increment";
import { GET as listOpening, POST as saveOpening, DELETE as deleteOpening } from "../src/app/api/tax/opening/route";
import { loadRunTax, tdsHook } from "../src/lib/payroll/tax";
import { buildPartB } from "../src/lib/handlers/form16";
import { computeFnfTax } from "../src/lib/settlement-tax";
import { POST as finance } from "../src/app/api/finance/route";
import { GET as tallyStatus } from "../src/app/api/tally/status/route";
import { POST as createInvoice } from "../src/app/api/invoices/route";
import { POST as form16 } from "../src/app/api/tax/form16/route";
import { POST as supplierInvoice } from "../src/app/api/contractors/invoices/route";
import { POST as runPayroll } from "../src/app/api/payroll/run/route";
import { companyDay } from "../src/lib/lifecycle";
import { fyOf } from "../src/lib/income-tax";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const HR: Who = { sub: "u-hr", role: "HR" };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const d = (day: string) => new Date(day.length === 10 ? `${day}T00:00:00.000Z` : day);
const call = async (fn: (req: Request, ctx: undefined) => Promise<Response>, who: Who, method: string, path: string, body?: unknown) => {
  shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c";
  const response = await fn(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), undefined);
  return { status: response.status, body: await response.json() };
};

describe("pay and billing audit fixes (database)", () => {
  let t: TestDb;
  let db: PrismaClient;
  let today: Date;
  let monthStart: Date;
  let prevStart: Date;
  let prevMonth = "";

  beforeAll(async () => {
    t = await startTestDb("audit-c-pay");
    db = t.db;
    shared.db = db;
    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C", modulesJson: { contractors: true } }, { id: "p", name: "Payroll company", code: "P" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u-phr", "HR", "p")] });
    const employee = (id: string, userId: string | null, extra: object = {}) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), userId, baseSalary: 20000, ...extra });
    await db.employee.createMany({ data: [
      employee("e-mgr", "u-mgr"), employee("e-emp", "u-emp"), employee("e-emp2", "u-emp2"),
      employee("e-s", null), employee("e-w", null), employee("e-tax", null, { baseSalary: 150000 }),
    ] });
    today = await companyDay("c", db);
    monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    prevStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
    prevMonth = iso(prevStart).slice(0, 7);
  }, 240_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  describe("C02 structure assignment while the previous month is unpaid", () => {
    let staffId = "";
    beforeAll(async () => {
      const staff = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Staff", components: [] });
      expect(staff.status, JSON.stringify(staff.body)).toBe(201);
      staffId = staff.body.structure.id;
      // Both worked last month, which has no payroll yet: it is paid on the current salary.
      await db.attendanceRecord.createMany({ data: ["e-s", "e-w"].map((employeeId) => ({ companyId: "c", employeeId, date: new Date(prevStart.getTime() + 2 * 86_400_000), status: "PRESENT" as const, workedMinutes: 480 })) });
    });

    it("schedules the structure change instead of blocking last month's payroll", async () => {
      const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-s", structureId: staffId, effectiveFrom: iso(monthStart), basic: 21000 });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.salary).toBeNull();
      expect(result.body.scheduled).toMatchObject({ waitsFor: prevMonth, structureName: "Staff" });
      // Payroll for last month still reads no structure from this month.
      expect(await db.employeeSalary.findUnique({ where: { employeeId: "e-s" } })).toBeNull();
      const scheduled = await db.salaryIncrement.findFirstOrThrow({ where: { employeeId: "e-s" } });
      expect(scheduled).toMatchObject({ status: "APPROVED", sourceRef: "structure-assignment", kind: "RESTRUCTURE", newStructureId: staffId, effectiveFrom: monthStart });
      // The basic is dated now, from the effective month (the old basic kept as the baseline).
      const revisions = await db.salaryRevision.findMany({ where: { employeeId: "e-s" }, orderBy: { effectiveFrom: "asc" } });
      expect(revisions.map((r) => [iso(r.effectiveFrom), Number(r.basicAmount)])).toEqual([["2020-01-01", 20000], [iso(monthStart), 21000]]);
      expect(await db.auditLog.count({ where: { action: "SALARY_STRUCTURE_SCHEDULED", entityId: scheduled.id } })).toBe(1);

      // A second assignment is refused while one is scheduled.
      const again = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-s", structureId: staffId, effectiveFrom: iso(monthStart) });
      expect(again.status).toBe(409);
      expect(again.body.error).toMatch(/already scheduled/);
      // The structures page shows it.
      const listed = await call(listAssignments, HR, "GET", "/api/payroll/structures/assign?q=E-S");
      expect(listed.body.employees.find((e: { id: string }) => e.id === "e-s").scheduled).toMatchObject({ structureName: "Staff" });
      // Listing increments does not move it while last month is unpaid.
      await db.$transaction((tx) => applyDueIncrements(tx, "c"));
      expect(await db.employeeSalary.findUnique({ where: { employeeId: "e-s" } })).toBeNull();
    });

    it("lets HR withdraw a scheduled assignment although its date has come", async () => {
      const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-w", structureId: staffId, effectiveFrom: iso(monthStart) });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.scheduled).not.toBeNull();
      // Same basic: no revision was written, none is removed.
      await db.salaryRevision.create({ data: { employeeId: "e-w", effectiveFrom: d("2020-01-01"), basicAmount: 20000, changedBy: "u-hr" } });
      const withdrawn = await db.$transaction((tx) => withdrawApprovedIncrement(tx, { sub: "u-hr", companyId: "c" }, result.body.scheduled.id, "Assigned by mistake"));
      expect(withdrawn.status).toBe("CANCELLED");
      expect(await db.salaryRevision.count({ where: { employeeId: "e-w" } })).toBe(1);
      expect(await db.employeeSalary.findUnique({ where: { employeeId: "e-w" } })).toBeNull();
    });

    it("puts today's basic back when a scheduled assignment with a new basic is withdrawn", async () => {
      const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-w", structureId: staffId, effectiveFrom: iso(monthStart), basic: 23500 });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      // The new basic is dated from the effective month, so today's basic already reads it.
      expect(Number((await db.employee.findUniqueOrThrow({ where: { id: "e-w" } })).baseSalary)).toBe(23500);
      await db.$transaction((tx) => withdrawApprovedIncrement(tx, { sub: "u-hr", companyId: "c" }, result.body.scheduled.id, "Wrong basic"));
      expect(Number((await db.employee.findUniqueOrThrow({ where: { id: "e-w" } })).baseSalary)).toBe(20000);
      expect(await db.salaryRevision.count({ where: { employeeId: "e-w", basicAmount: 23500 } })).toBe(0);
    });

    it("moves the structure once last month's payroll is calculated", async () => {
      await db.payrollRun.create({ data: { id: "prev-run", companyId: "c", month: prevMonth, status: "COMPLETED" } });
      try {
        expect(await db.$transaction((tx) => applyDueIncrements(tx, "c"))).toBe(1);
        const salary = await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-s" } });
        expect(salary).toMatchObject({ structureId: staffId, effectiveFrom: monthStart });
        expect(Number(salary.basicAmount)).toBe(21000);
        expect((await db.salaryIncrement.findFirstOrThrow({ where: { employeeId: "e-s" } })).status).toBe("APPLIED");
        // With last month calculated, a new assignment applies at once.
        const other = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Workers", components: [] });
        const now = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-w", structureId: other.body.structure.id, effectiveFrom: iso(monthStart) });
        expect(now.status, JSON.stringify(now.body)).toBe(200);
        expect(now.body.scheduled).toBeNull();
        expect(now.body.salary).toMatchObject({ structureId: other.body.structure.id });
      } finally {
        await db.payrollRun.delete({ where: { id: "prev-run" } });
      }
    });
  });

  describe("C04 opening YTD for TDS", () => {
    it("lets HR record, correct and remove it with an audit trail; others cannot", async () => {
      const fy = fyOf(prevMonth);
      const body = { employeeCode: "E-TAX", fy, throughMonth: prevMonth, taxableSalary: 900000, tds: 50000, employeePf: 10800, note: "From the old payroll" };
      expect((await call(saveOpening, MGR, "POST", "/api/tax/opening", body)).status).toBe(403);
      expect((await call(saveOpening, EMP, "POST", "/api/tax/opening", body)).status).toBe(403);
      expect((await call(listOpening, EMP, "GET", `/api/tax/opening?fy=${fy}`)).status).toBe(403);

      const created = await call(saveOpening, HR, "POST", "/api/tax/opening", body);
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      expect(created.body.balance).toMatchObject({ throughMonth: prevMonth, taxableSalary: 900000, tds: 50000, employeePf: 10800, professionalTax: 0 });
      const updated = await call(saveOpening, HR, "POST", "/api/tax/opening", { ...body, tds: 52000 });
      expect(updated.status).toBe(200);
      expect(await db.taxOpeningBalance.count({ where: { employeeId: "e-tax" } })).toBe(1);
      const audits = await db.auditLog.findMany({ where: { entity: "TaxOpeningBalance" } });
      expect(audits.map((a) => a.action).sort()).toEqual(["TAX_OPENING_CREATED", "TAX_OPENING_UPDATED"]);
      const update = audits.find((a) => a.action === "TAX_OPENING_UPDATED")!;
      expect(update.metaJson).toMatchObject({ before: { tds: 50000 }, after: { tds: 52000 } });

      // Months that have not ended, other years and unknown employees are refused.
      expect((await call(saveOpening, HR, "POST", "/api/tax/opening", { ...body, throughMonth: iso(monthStart).slice(0, 7) })).status).toBe(400);
      expect((await call(saveOpening, HR, "POST", "/api/tax/opening", { ...body, employeeCode: "NOBODY" })).status).toBe(404);
      const negative = await call(saveOpening, HR, "POST", "/api/tax/opening", { ...body, tds: -1 });
      expect(negative.status).toBe(400);
      expect(negative.body.error).toMatch(/cannot be negative/);

      const listed = await call(listOpening, HR, "GET", `/api/tax/opening?fy=${fy}`);
      expect(listed.body.balances).toHaveLength(1);
      expect(listed.body.balances[0]).toMatchObject({ tds: 52000, employee: { employeeCode: "E-TAX" } });
      expect((await call(deleteOpening, HR, "DELETE", `/api/tax/opening?id=${listed.body.balances[0].id}`)).status).toBe(200);
      expect(await db.taxOpeningBalance.count()).toBe(0);
      expect(await db.auditLog.count({ where: { action: "TAX_OPENING_DELETED" } })).toBe(1);
    });

    it("refuses an opening YTD that covers a month payroll calculated here", async () => {
      await db.payrollRun.create({ data: { id: "run-0825", companyId: "c", month: "2025-08", status: "COMPLETED" } });
      await db.payslip.create({ data: { payrollRunId: "run-0825", employeeId: "e-tax", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 150000, totalDeductions: 0, netPay: 150000, componentsJson: { lines: [] } } });
      const result = await call(saveOpening, HR, "POST", "/api/tax/opening", { employeeCode: "E-TAX", fy: "2025-26", throughMonth: "2025-08", taxableSalary: 1, tds: 0 });
      expect(result.status).toBe(409);
      expect(result.body.error).toMatch(/already covers 2025-08/);
      await db.payslip.deleteMany({ where: { payrollRunId: "run-0825" } });
      await db.payrollRun.delete({ where: { id: "run-0825" } });
    });

    it("payroll TDS counts the opening salary and tax for the months after it", async () => {
      await db.taxOpeningBalance.create({ data: { companyId: "c", employeeId: "e-tax", fy: "2025-26", throughMonth: "2025-08", taxableSalary: 750000, tds: 40000, employeePf: 9000, professionalTax: 1000, updatedById: "u-hr" } });
      const [september, august] = await db.$transaction(async (tx) => [
        (await loadRunTax(tx, "c", "2025-09", ["e-tax", "e-mgr"])),
        (await loadRunTax(tx, "c", "2025-08", ["e-tax"])),
      ]);
      const tax = september.get("e-tax")!;
      expect(tax).toMatchObject({ ytdGross: 750000, ytdTds: 40000, ytdPf: 9000, ytdPt: 1000, warning: null });
      expect(september.get("e-mgr")).toMatchObject({ ytdGross: 0, ytdTds: 0 });
      // Not for a month the opening already covers: left out, with a warning.
      expect(august.get("e-tax")!.ytdGross).toBe(0);
      expect(august.get("e-tax")!.warning).toMatch(/opening YTD for FY 2025-26 runs to 2025-08/);

      // The year's tax on the opening salary raises September's TDS.
      const ctx = { taxableGross: 150000, nonWageGross: 0, pfEmployee: 1800, professionalTax: 200 };
      const withOpening = tdsHook(tax, "2025-09", 150000)(ctx as never)!.amount;
      const without = tdsHook({ ...tax, ytdGross: 0, ytdTds: 0, ytdPf: 0, ytdPt: 0 }, "2025-09", 150000)(ctx as never)!.amount;
      expect(withOpening).toBeGreaterThan(without);
      await db.taxOpeningBalance.deleteMany({});
    });

    it("Form 16 Part B and full and final TDS count the opening YTD", async () => {
      // FY 2024-25: paid outside this system to August, payroll here from September.
      await db.taxOpeningBalance.create({ data: { companyId: "c", employeeId: "e-tax", fy: "2024-25", throughMonth: "2024-08", taxableSalary: 750000, tds: 40000, employeePf: 9000, professionalTax: 1000, updatedById: "u-hr" } });
      await db.payrollRun.create({ data: { id: "run-0924", companyId: "c", month: "2024-09", status: "COMPLETED" } });
      await db.payslip.create({ data: { payrollRunId: "run-0924", employeeId: "e-tax", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 150000, totalDeductions: 12000, netPay: 138000,
        componentsJson: { lines: [{ code: "BASIC", name: "Basic", type: "EARNING", amount: 150000 }, { code: "TDS", name: "TDS", type: "DEDUCTION", amount: 12000 }] } } });
      const partB = await db.$transaction((tx) => buildPartB(tx, "c", "e-tax", "2024-25"));
      expect(partB.salary.section17_1).toBe(900000);
      expect(partB.tdsDeducted.opening).toEqual({ throughMonth: "2024-08", amount: 40000 });
      expect(partB.tdsDeducted.total).toBe(52000);
      expect(partB.balance).toBe(Math.round((partB.tax.total - 52000) * 100) / 100);
      expect(partB.notes.some((n) => n.startsWith("Includes the opening YTD HR entered for the months to 2024-08"))).toBe(true);

      const fnf = await db.$transaction((tx) => computeFnfTax(tx, { companyId: "c", employeeId: "e-tax", lastDay: d("2024-10-31"), amounts: { salary: 10000 } }));
      expect(fnf.working).toMatch(/INR 150000\.00 on payslips \+ INR 750000\.00 opening YTD to 2024-08/);
      expect(fnf.working).toMatch(/less TDS deducted INR 52000\.00/);
      await db.payslip.deleteMany({ where: { payrollRunId: "run-0924" } });
      await db.payrollRun.delete({ where: { id: "run-0924" } });
      await db.taxOpeningBalance.deleteMany({});
    });
  });

  describe("C06 expense receipts", () => {
    it("accepts the claimant's own uploaded receipt and refuses anyone else's", async () => {
      const doc = (id: string, employeeId: string) => ({ id, companyId: "c", employeeId, ownerKind: "EMPLOYEE", name: "receipt.pdf", fileUrl: "encrypted", category: "Expense receipt", encrypted: Buffer.from("x"), mime: "application/pdf" });
      await db.document.createMany({ data: [doc("doc-own", "e-emp"), doc("doc-other", "e-emp2")] });
      const date = iso(today);
      const other = await call(finance, EMP, "POST", "/api/finance", { action: "expense", category: "Travel", reason: "Taxi", amount: 120, date, documentId: "doc-other" });
      expect(other.status).toBe(400);
      expect(other.body.error).toMatch(/receipt/);
      expect(await db.expenseClaim.count({ where: { employeeId: "e-emp" } })).toBe(0);
      const own = await call(finance, EMP, "POST", "/api/finance", { action: "expense", category: "Travel", reason: "Taxi", amount: 120, date, documentId: "doc-own" });
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      expect((await db.expenseClaim.findFirstOrThrow({ where: { employeeId: "e-emp" } })).receiptUrl).toBe("/api/documents?id=doc-own");
      // Without a receipt, as before.
      expect((await call(finance, EMP, "POST", "/api/finance", { action: "expense", category: "Travel", reason: "Bus", amount: 20, date })).status).toBe(200);
    });
  });

  describe("C08 Tally tab", () => {
    it("does not contact Tally until Check connection is clicked", async () => {
      tally.check.mockClear();
      const opened = await call(tallyStatus, ADMIN, "GET", "/api/tally/status");
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      expect(tally.check).not.toHaveBeenCalled();
      expect(tally.companies).not.toHaveBeenCalled();
      expect(opened.body).toMatchObject({ probed: false, reachable: false, lastCheck: null });
      expect(opened.body.detail).toMatch(/Not checked yet/);
      expect(await db.tallySyncLog.count({ where: { kind: "STATUS" } })).toBe(0);

      tally.check.mockResolvedValueOnce({ reachable: true, address: "127.0.0.1", detail: "Tally answered" });
      const probed = await call(tallyStatus, ADMIN, "GET", "/api/tally/status?probe=1");
      expect(probed.status).toBe(200);
      expect(tally.check).toHaveBeenCalledTimes(1);
      expect(probed.body).toMatchObject({ probed: true, reachable: true, tallyCompanies: ["Test company"] });
      expect(await db.tallySyncLog.count({ where: { kind: "STATUS" } })).toBe(1);

      // Opening the tab again shows the last check, still without contacting Tally.
      const reopened = await call(tallyStatus, ADMIN, "GET", "/api/tally/status");
      expect(tally.check).toHaveBeenCalledTimes(1);
      expect(reopened.body).toMatchObject({ probed: false, lastCheck: { reachable: true, detail: "Tally answered" } });
      expect(reopened.body.detail).toMatch(/last check found Tally reachable/);
    });
  });

  describe("C20 readable validation errors", () => {
    it("explains a bad invoice or Form 16 request in plain words", async () => {
      const empty = await call(createInvoice, ADMIN, "POST", "/api/invoices", { clientId: "x", date: iso(today), lines: [] });
      expect(empty.status).toBe(400);
      expect(empty.body.error).toBe("Add at least one invoice line");
      const badLine = await call(createInvoice, ADMIN, "POST", "/api/invoices", { clientId: "x", date: iso(today), lines: [{ description: "Labour", qty: 0, rate: 100, gstRate: 18 }] });
      expect(badLine.status).toBe(400);
      expect(badLine.body.error).toMatch(/^Line 1: /);
      expect(badLine.body.error).not.toMatch(/Too small|Invalid input/);
      const nothing = await call(createInvoice, ADMIN, "POST", "/api/invoices");
      expect(nothing.body.error).toMatch(/client, invoice date and at least one line/);

      const noAction = await call(form16, HR, "POST", "/api/tax/form16", { fy: "2025-26", employeeIds: ["e-tax"] });
      expect(noAction.status).toBe(400);
      expect(noAction.body.error).toMatch(/send action "generate"/);
      const noBody = await call(form16, HR, "POST", "/api/tax/form16");
      expect(noBody.body.error).toMatch(/financial year \(fy\) and the employees/);
      const noEmployees = await call(form16, HR, "POST", "/api/tax/form16", { action: "generate", fy: "2025-26", employeeIds: [] });
      expect(noEmployees.body.error).toBe("Choose at least one employee");
      for (const result of [empty, badLine, nothing, noAction, noBody, noEmployees]) expect(result.body.error).not.toMatch(/Invalid input/);
    });
  });

  describe("C24 supplier invoice date", () => {
    it("accepts a bill dated after the supply month within 45 days", async () => {
      await db.contractor.create({ data: { id: "prov", companyId: "c", name: "Provider", licenseNo: "LIC-1" } });
      const create = (number: string, month: string, date: string) => call(supplierInvoice, ADMIN, "POST", "/api/contractors/invoices", { action: "create", contractorId: "prov", month, number, date, taxable: 1000, gst: 0 });
      const late = await create("INV-LATE", "2025-06", "2025-07-05");
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      const tooLate = await create("INV-TOO-LATE", "2025-06", "2025-08-15");
      expect(tooLate.status).toBe(400);
      expect(tooLate.body.error).toMatch(/within 45 days after it \(by 2025-08-14\)/);
      expect((await create("INV-EARLY", "2025-06", "2025-05-31")).status).toBe(400);
      const future = new Date(today.getTime() + 2 * 86_400_000);
      const ahead = await create("INV-FUTURE", iso(today).slice(0, 7), iso(future));
      expect(ahead.status).toBe(400);
      expect(ahead.body.error).toMatch(/cannot be after today/);
    });
  });

  // One payroll run of August 2025 in company "p".
  describe("payroll run inputs and warnings (C03, C07, C10, C11, C16)", () => {
    const slips = new Map<string, { lopDays: number; json: { lines: { code: string; amount: number }[]; inputs: { unpaidDays?: number; buckets: { minutes: number }[] } } }>();
    let warnings: string[] = [];

    beforeAll(async () => {
      await db.location.createMany({ data: [{ id: "p-ns", companyId: "p", name: "Unmapped plant" }, { id: "p-mh", companyId: "p", name: "Pune plant", state: "MH" }] });
      const person = (id: string, locationId: string, extra: object = {}) => ({ id, companyId: "p", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), baseSalary: 20000, locationId, ...extra });
      await db.employee.createMany({ data: [person("p1", "p-ns"), person("p2", "p-mh"), person("p3", "p-mh", { employmentType: "CONTRACT" })] });
      await db.contractor.create({ data: { id: "p-prov", companyId: "p", name: "Provider", licenseNo: "LIC-P" } });
      // August 2025: Sundays off. p1 is absent on 20 and 21 August and works 53 minutes over on 5 August.
      const rows = [];
      for (const employeeId of ["p1", "p2", "p3"]) {
        for (let day = 1; day <= 31; day++) {
          const date = `2025-08-${String(day).padStart(2, "0")}`;
          if (new Date(date).getUTCDay() === 0) continue;
          if (employeeId === "p1" && (day === 20 || day === 21)) continue;
          const worked = employeeId === "p1" && day === 5 ? 533 : 480;
          rows.push({ companyId: "p", employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: worked, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: new Date(d(`${date}T03:30:00Z`).getTime() + worked * 60_000) });
        }
      }
      await db.attendanceRecord.createMany({ data: rows });
      // Approved as 60 minutes: the approval rounds to 15 minutes.
      await db.overtimeLog.create({ data: { id: "ot-p1", companyId: "p", employeeId: "p1", date: d("2025-08-05"), status: "APPROVED", actualMinutes: 60, multiplier: 2, otType: "WEEKDAY" } });
      // p2 chose the old regime; FY 2025-26 has no published old-regime rule.
      await db.taxDeclaration.create({ data: { companyId: "p", employeeId: "p2", fy: "2025-26", regime: "OLD", status: "SUBMITTED", itemsJson: [{ section: "80C", declared: 150000 }] } });

      const response = await call(runPayroll, { sub: "u-phr", role: "HR", companyId: "p" }, "POST", "/api/payroll/run", { month: "2025-08" });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      warnings = response.body.run.totalsJson.warnings ?? [];
      for (const slip of await db.payslip.findMany({ where: { payrollRunId: response.body.run.id } })) slips.set(slip.employeeId, { lopDays: Number(slip.lopDays), json: slip.componentsJson as never });
    }, 240_000);

    it("stores the unpaid days the run used (PF NCP / ESI days, C03)", () => {
      expect(slips.get("p1")!.json.inputs.unpaidDays).toBe(2);
      expect(slips.get("p2")!.json.inputs.unpaidDays).toBe(0);
    });

    it("pays approved overtime rounded like the approval (C11)", () => {
      expect(slips.get("p1")!.json.inputs.buckets).toEqual([{ minutes: 60, multiplier: 2 }]);
    });

    it("warns about PT at a plant without a state (C07)", () => {
      const pt = slips.get("p1")!.json.lines.find((l) => l.code === "PT")?.amount ?? 0;
      expect(pt).toBeGreaterThan(0);
      const warning = warnings.find((w) => w.startsWith("Professional tax was deducted"));
      expect(warning).toMatch(/1 employee\(s\) at a plant with no State\/UT \(Unmapped plant\): P1\./);
    });

    it("lists old-regime employees without a published rule (C16)", () => {
      const warning = warnings.find((w) => w.startsWith("Income tax rule missing"));
      expect(warning).toMatch(/1 employee\(s\) chose the old regime but FY 2025-26 has no published old-regime income tax rule: P2\./);
    });

    it("lists contract employees on no roster for the month (C10)", () => {
      expect(warnings.find((w) => /contract employee\(s\) are not on any contractor roster/.test(w))).toMatch(/^1 contract employee\(s\) are not on any contractor roster for 2025-08: P3\./);
    });
  });
});
