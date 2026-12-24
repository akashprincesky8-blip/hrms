import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Tax, full and final and statutory-rule audit fixes against a real embedded
 * PostgreSQL: mid-year TDS rule publishing (H1), plant-restricted rule
 * writers, the shared period lock (#10), PF rule options and EPS/PF flags in
 * the ECR (#15, #16), employee-only proof documents (#3), carry-forward after
 * an encashment decision (#6), and the settlement's TDS, in-service
 * encashment and canteen recovery through prepare, reject, pay and Form 16
 * Part B (H3, M9, M10).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "maker", companyId: "c", employeeId: "actor" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as RULES, PATCH as RULE_ACT, POST as RULE_NEW } from "../src/app/api/compliance/rules/route";
import { POST as FILE } from "../src/app/api/compliance/filings/route";
import { POST as settle } from "../src/app/api/settlements/route";
import { GET as preview } from "../src/app/api/settlements/preview/route";
import { assertPayrollOpen, ruleFor } from "../src/lib/statutory-rules";
import { assertOwnDocuments } from "../src/app/api/tax/_shared";
import { leaveEncashmentHandler } from "../src/lib/handlers/leave-encashment";
import { buildPartB } from "../src/lib/handlers/form16";

// Arbitrary test numbers, not statutory values.
const NEW_TDS = { regime: "NEW", slabs: [{ upto: 50_000, rate: 0 }, { upto: null, rate: 10 }], standardDeduction: 0, rebateLimit: 0, rebateMarginalRelief: false, cessRate: 0 };
const PF = { employeeRate: 12, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15_000, ceilingApplies: true };

const d = (day: string) => new Date(`${day}T00:00:00.000Z`);
const json = async (res: Response) => ({ status: res.status, body: await res.json() });
const as = (sub: string, role = "HR", companyId = "c") => { shared.sub = sub; shared.role = role; shared.companyId = companyId; };
const ruleReq = (method: string, body?: unknown) => new Request("http://localhost/api/compliance/rules", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const createRule = async (body: Record<string, unknown>) => json(await RULE_NEW(ruleReq("POST", { sourceRef: "Notification No. T-1 dated 2026-03-01", ...body }), undefined));
const ruleAct = async (body: Record<string, unknown>) => json(await RULE_ACT(ruleReq("PATCH", body), undefined));
const send = (path: string, data: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const exit = async (input: object) => json(await settle(send("/api/settlements", input), undefined));
const look = async (code: string) => json(await preview(new Request(`http://localhost/api/settlements/preview?code=${code}`), undefined));

/** Create as `maker` (HR), review as `checker` (HR), publish as `admin`, all in `companyId`. */
async function publishRule(body: Record<string, unknown>, companyId = "c") {
  as("maker", "HR", companyId);
  const made = await createRule(body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  as("checker", "HR", companyId);
  expect((await ruleAct({ action: "review", id: made.body.rule.id })).status).toBe(200);
  as("admin", "ADMIN", companyId);
  return ruleAct({ action: "publish", id: made.body.rule.id });
}

describe("tax, full and final and statutory rule audit fixes", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-tax-fnf-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "other", name: "Other", code: "O" }, { id: "third", name: "Third", code: "T" }] });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26 } } });
    await db.location.create({ data: { id: "pune", companyId: "c", name: "Pune", state: "MH" } });
    await db.user.create({ data: { id: "plant-hr", email: "plant-hr@example.test", passwordHash: "x", role: "HR", companyId: "c" } });
    await db.userPlantAccess.create({ data: { userId: "plant-hr", locationId: "pune" } });
    const person = (id: string, extra: Record<string, unknown>) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2024-01-01"), baseSalary: 30_000, ...extra });
    // A leaves on 20 June 2026 (under five years: no gratuity). B stays.
    await db.employee.createMany({ data: [person("a", { status: "EXITED", dateOfLeaving: d("2026-06-20") }), person("b", {}), person("actor", {})] });
    await db.separation.create({ data: { companyId: "c", employeeId: "a", type: "RESIGNATION", stage: "RELIEVED", reason: "Moving", requestedOn: d("2026-06-01"), noticeDays: 0, noticeStart: d("2026-06-01"), actualLastDay: d("2026-06-20"), createdById: "x" } });
    await db.leaveType.create({ data: { id: "lt-el", companyId: "c", name: "Earned Leave", code: "EL", annualQuota: 15, isEncashable: true, isCarryForward: true, maxCarryForward: 30 } });
    // A has taken the whole 2026 earned leave: nothing left to encash on exit.
    await db.leaveBalance.create({ data: { employeeId: "a", leaveTypeId: "lt-el", year: 2026, entitled: 15, used: 15 } });
  }, 240_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("publishes an income-tax rule after processed months but not while a run is processing (H1)", async () => {
    // Payroll for April to June 2026 is processed and locked; A's slips carry no TDS.
    for (const month of ["2026-04", "2026-05", "2026-06"]) {
      const run = await shared.db.payrollRun.create({ data: { companyId: "c", month, status: "LOCKED", processedById: "p", approvedById: "q", approvedAt: d("2026-07-01"), paidAt: d("2026-07-02") } });
      await shared.db.payslip.create({ data: { payrollRunId: run.id, employeeId: "a", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 30_000, totalDeductions: 0, netPay: 30_000,
        componentsJson: { lines: [{ code: "BASIC", name: "Basic", type: "EARNING", amount: 30_000 }] } } });
    }
    const tds = await publishRule({ kind: "TDS", effectiveFrom: "2026-04-01", payload: NEW_TDS });
    expect(tds.status, JSON.stringify(tds.body)).toBe(200);
    expect((await ruleFor(shared.db, { companyId: "c", kind: "TDS", on: d("2026-04-01"), regime: "NEW" }))?.version).toBe(1);
    // Other kinds keep refusing a backdated publish into processed months.
    const pf = await publishRule({ kind: "PF", effectiveFrom: "2026-04-01", payload: PF });
    expect(pf.status).toBe(409);
    expect(pf.body.error).toMatch(/2026-04 \(locked\)/);

    await shared.db.payrollRun.create({ data: { companyId: "third", month: "2026-05", status: "PROCESSING" } });
    const processing = await publishRule({ kind: "TDS", effectiveFrom: "2026-04-01", payload: NEW_TDS }, "third");
    expect(processing.status).toBe(409);
    expect(processing.body.error).toMatch(/being processed/);
  });

  it("tells the page who may publish and keeps plant-restricted users off company-wide rules", async () => {
    as("maker", "HR");
    expect((await json(await RULES(ruleReq("GET"), undefined))).body.me).toMatchObject({ id: "maker", canPublish: false });
    as("admin", "ADMIN");
    expect((await json(await RULES(ruleReq("GET"), undefined))).body.me).toMatchObject({ canPublish: true });
    as("plant-hr", "HR");
    const refused = await createRule({ kind: "BONUS", effectiveFrom: "2031-04-01", payload: { minPercent: 5, maxPercent: 50, eligibilityWageCeiling: 1000, calculationCeiling: 500, useMinimumWageIfHigher: false } });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/whole company/);
  });

  it("lets payroll writers share a month's period lock while lock and unlock stay exclusive (#10)", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const first = shared.db.$transaction(async (tx) => {
      await assertPayrollOpen(tx, "c", d("2026-11-01"), d("2026-11-30"), "Test write");
      entered();
      await hold;
    }, { timeout: 30_000 });
    await inside;
    // A second writer for the same month is not blocked by the first.
    const second = await shared.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
      await assertPayrollOpen(tx, "c", d("2026-11-01"), d("2026-11-30"), "Test write");
      return "ok";
    }, { timeout: 10_000 });
    expect(second).toBe("ok");
    // Locking the month (exclusive) waits for the writer.
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '300ms'");
    await expect(client.query("SELECT hrms_period_lock('c', '2026-11')")).rejects.toThrow(/lock timeout/);
    await client.query("ROLLBACK");
    release();
    await first;
  });

  it("accepts the PF options and reports PF and EPS flags in the ECR (#15, #16)", async () => {
    const pf = await publishRule({ kind: "PF", effectiveFrom: "2026-04-01", payload: { ...PF, higherPensionAllowed: true, adminChargesMinimum: 500 } }, "other");
    expect(pf.status, JSON.stringify(pf.body)).toBe(200);
    expect((await ruleFor(shared.db, { companyId: "other", kind: "PF", on: d("2026-04-15") }))?.payload).toMatchObject({ higherPensionAllowed: true, adminChargesMinimum: 500 });

    const db = shared.db;
    await db.user.createMany({ data: [{ id: "o-hr", email: "o-hr@example.test", passwordHash: "x", role: "HR", companyId: "other" }] });
    const worker = (id: string, extra: Record<string, unknown>) => ({ id, companyId: "other", employeeCode: id.toUpperCase(), firstName: id, lastName: "Worker", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), dateOfBirth: d("1990-01-01"), ...extra });
    await db.employee.createMany({ data: [worker("o1", { uanNumber: "100200300400", epsEligible: false }), worker("o2", { uanNumber: "100200300401", pfApplicable: false })] });
    const run = await db.payrollRun.create({ data: { companyId: "other", month: "2026-04", status: "LOCKED", processedById: "o-hr", approvedById: "admin", approvedAt: d("2026-05-02") } });
    for (const id of ["o1", "o2"]) {
      await db.payslip.create({ data: { payrollRunId: run.id, employeeId: id, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 10_000, totalDeductions: 1_200, netPay: 8_800,
        componentsJson: { lines: [{ code: "BASIC", name: "Basic", type: "EARNING", amount: 10_000 }, { code: "PF", name: "PF", type: "DEDUCTION", amount: 1_200 }], inputs: { basic: 10_000, components: [] } } } });
    }
    as("o-hr", "HR", "other");
    const filed = await json(await FILE(new Request("http://localhost/api/compliance/filings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "PF_ECR", month: "2026-04" }) }), undefined));
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect(JSON.stringify(filed.body.errors)).toMatch(/marked PF not applicable/);
    expect(filed.body.filing.totalsJson).toMatchObject({ adminCharges: 500 });
    const content = (await db.statutoryFiling.findUniqueOrThrow({ where: { id: filed.body.filing.id } })).content ?? "";
    const o1 = content.split("\r\n").find((line) => line.startsWith("100200300400#~#"))!.split("#~#");
    // EPS not eligible: no EPS wages and no EPS share, the employer share all to EPF.
    expect([o1[4], o1[7], o1[8]]).toEqual(["0", "0", "1200"]);
  });

  it("finds proof documents only among the employee's own documents (#3)", async () => {
    const doc = (id: string, extra: Record<string, unknown>) => shared.db.document.create({ data: { id, employeeId: "b", name: id, fileUrl: `/files/${id}`, encrypted: Buffer.from("x"), companyId: "c", ...extra } });
    await doc("own", {});
    await doc("resume", { ownerKind: "CANDIDATE" });
    await doc("foreign", { companyId: "other" });
    await expect(assertOwnDocuments(shared.db, "c", "b", ["own"])).resolves.toBeUndefined();
    await expect(assertOwnDocuments(shared.db, "c", "b", ["own", "resume"])).rejects.toThrow(/not found/);
    await expect(assertOwnDocuments(shared.db, "c", "b", ["foreign"])).rejects.toThrow(/not found/);
  });

  it("re-derives next year's carried-forward leave when an encashment is rejected (#6)", async () => {
    const db = shared.db;
    // 2025: 15 entitled, 5 reserved by a pending encashment, so 10 carried into 2026.
    await db.leaveBalance.createMany({ data: [
      { employeeId: "b", leaveTypeId: "lt-el", year: 2025, entitled: 15, used: 0, pending: 5 },
      { employeeId: "b", leaveTypeId: "lt-el", year: 2026, entitled: 15, carriedForward: 10, used: 0 },
    ] });
    const row = await db.leaveEncashment.create({ data: { companyId: "c", employeeId: "b", leaveTypeId: "lt-el", context: "IN_SERVICE", days: 5, ratePerDay: 1_000, amount: 5_000,
      basisJson: { leaveYear: 2025 }, requestedById: "x", createdAt: d("2025-12-01") } });
    const request = { id: "req-1", companyId: "c", entityType: "LeaveEncashment", entityId: row.id, title: "Encashment" } as unknown as ApprovalRequest;
    await db.$transaction(async (tx) => { await leaveEncashmentHandler.onRejected!(tx, request); });
    const next = await db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId: "b", leaveTypeId: "lt-el", year: 2026 } } });
    expect(Number(next.carriedForward)).toBe(15);
    expect((await db.leaveEncashment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("REJECTED");
  });

  it("computes the settlement's TDS, pays the approved in-service encashment and recovers unbilled canteen (H3, M9, M10)", async () => {
    const db = shared.db;
    const encash = await db.leaveEncashment.create({ data: { companyId: "c", employeeId: "a", leaveTypeId: "lt-el", context: "IN_SERVICE", status: "APPROVED", days: 5, ratePerDay: 1_000, amount: 5_000,
      basisJson: { leaveYear: 2026 }, requestedById: "x" } });
    const meal = await db.canteenMeal.create({ data: { companyId: "c", code: "LUNCH", name: "Lunch", employeeRate: 50, effectiveFrom: d("2026-01-01"), createdById: "x" } });
    const meals = await db.canteenConsumption.create({ data: { companyId: "c", employeeId: "a", date: d("2026-06-15"), mealId: meal.id, mealCode: "LUNCH", quantity: 3, rate: 50, amount: 150, createdById: "x" } });

    as("preparer", "HR");
    const pre = await look("A");
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    const c = pre.body.computed;
    expect(c.inServicePayable).toMatchObject({ amount: 5_000, rows: [expect.objectContaining({ id: encash.id })] });
    expect(c.recoveries.canteen).toMatchObject({ amount: 150, entryIds: [meals.id] });
    // 90,000 on payslips + 5,000 encashment = 95,000; 10% above 50,000 = 4,500, nothing deducted yet.
    expect(c.tax).toMatchObject({ fy: "2026-27", regime: "NEW", gross: 5_000, taxable: 5_000, tds: 4_500 });
    expect(c.proposedNet).toBe(350);

    const base = { action: "prepare", code: "A", receiver: "B", pendingWork: "None", assets: "Returned", access: "Revoked", clearance: "HR-1", arrears: 0, overtime: 0, bonus: 0, other: 0, deductions: 0,
      gratuityBasis: "Not eligible", leave: 0, notice: 0, gratuity: 0 };
    const first = await exit(base);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const row = await db.exitCase.findFirstOrThrow({ where: { employeeId: "a" } });
    expect(Number(row.net)).toBe(350);
    expect(row.breakdown).toMatchObject({ inServiceEncashment: 5_000, canteenRecovery: 150, tds: 4_500 });
    expect((await db.leaveEncashment.findUniqueOrThrow({ where: { id: encash.id } })).exitCaseId).toBe(row.id);
    expect((await db.canteenConsumption.findUniqueOrThrow({ where: { id: meals.id } })).exitCaseId).toBe(row.id);
    // While linked, a second preview does not offer them again.
    expect((await look("A")).body.computed.inServicePayable.amount).toBe(0);

    // Rejecting releases the links so the next settlement picks them up again.
    as("reviewer", "ADMIN");
    expect((await exit({ action: "review", id: row.id, approve: false, note: "Recheck" })).status).toBe(200);
    expect((await db.leaveEncashment.findUniqueOrThrow({ where: { id: encash.id } })).exitCaseId).toBeNull();
    expect((await db.canteenConsumption.findUniqueOrThrow({ where: { id: meals.id } })).exitCaseId).toBeNull();

    // A TDS other than the computed one needs a reason; the leave exemption needs its basis.
    as("preparer", "HR");
    expect((await exit({ ...base, tds: 100 })).body.error).toMatch(/reason/i);
    expect((await exit({ ...base, exemptions: { gratuity: 0, leave: 5_000 } })).body.error).toMatch(/basis for the exempt/);
    const second = await exit({ ...base, exemptions: { gratuity: 0, leave: 5_000, basis: "Section 10(10AA)" } });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const again = await db.exitCase.findFirstOrThrow({ where: { employeeId: "a", id: { not: row.id } } });
    // Exempt encashment: 90,000 taxable for the year -> 4,000.
    expect(again.breakdown).toMatchObject({ tds: 4_000, tax: { taxable: 0, exempt: { leave: 5_000 } } });
    expect(Number(again.net)).toBe(850);

    as("reviewer", "ADMIN");
    expect((await exit({ action: "review", id: again.id, approve: true, note: "Verified" })).status).toBe(200);
    expect((await exit({ action: "pay", id: again.id, reference: "NEFT-FNF", paidOn: "2026-07-05" })).status).toBe(200);
    expect((await db.leaveEncashment.findUniqueOrThrow({ where: { id: encash.id } })).status).toBe("APPLIED");

    // Form 16 Part B counts the settlement: its encashment as exempt and its TDS in Q2 (paid in July).
    const partB = await buildPartB(db, "c", "a", "2026-27");
    expect(partB.salary.fromSettlement).toBe(5_000);
    expect(partB.exemptionsSection10.bySection).toMatchObject({ "10(10AA) leave encashment": 5_000 });
    expect(partB.tdsDeducted.total).toBe(4_000);
    expect(partB.tdsDeducted.quarters.find((q) => q.months.includes("2026-07"))?.amount).toBe(4_000);
    expect(partB.taxableIncome).toBe(90_000);
  });
});
