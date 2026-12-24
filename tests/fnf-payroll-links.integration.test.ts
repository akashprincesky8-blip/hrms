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
 * Items settled in a full and final settlement are not paid or recovered
 * again by payroll, and stop warning there: in-service leave encashments,
 * canteen entries (CanteenConsumption.exitCaseId), fine instalments and fine
 * refunds (FineRecovery.exitCaseId). Also: the month's TDS leaves late and
 * gate-pass deductions out of taxable salary (NON_TAXABLE_LINES), a published
 * OT rule sets the overtime rate, and an in-service encashment request
 * re-derives a later year's carried-forward leave.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "maker", companyId: "c", employeeId: undefined as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll } from "../src/app/api/payroll/run/route";
import { POST as settle } from "../src/app/api/settlements/route";
import { GET as preview } from "../src/app/api/settlements/preview/route";
import { POST as requestEncashment } from "../src/app/api/leave/encashments/route";
import "../src/lib/handlers/leave-encashment";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { getCompanySettings } from "../src/lib/attendance";
import { dateOnlyInTimeZone } from "../src/lib/utils";

const d = (day: string) => new Date(day.length === 10 ? `${day}T00:00:00.000Z` : day);
const send = (path: string, data: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });
const as = (sub: string, role = "HR", companyId = "c") => { shared.sub = sub; shared.role = role; shared.companyId = companyId; shared.employeeId = undefined; };
const MONTH = "2025-07";

type Line = { code: string; type: string; amount: number };
type Slip = { lines: Line[]; warnings?: string[]; inputs: { buckets: { minutes: number; multiplier: number }[]; otRule?: { rateMultiplier: number; source: string }; canteenEntryIds?: string[]; leaveEncashmentIds?: string[] } };
const amount = (slip: Slip, code: string) => slip.lines.find((l) => l.code === code)?.amount;

describe("full and final links in payroll", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let warnings: string[] = [];
  const slips = new Map<string, Slip>();

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-fnf-links-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Leave company", code: "C2" }] });
    const person = (id: string, extra: Record<string, unknown> = {}, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), baseSalary: 20_000, ...extra });
    // X left on 20 June 2025 (under five years: no gratuity) and is settled in F&F.
    // Y leaves on 31 July with items already settled in an exit case; Z had a
    // rejected exit case; W works overtime; T1 and T2 earn the same, T1 has
    // unpaid gate passes.
    await db.employee.createMany({ data: [
      person("x", { status: "EXITED", dateOfJoining: d("2024-01-01"), dateOfLeaving: d("2025-06-20"), baseSalary: 30_000 }),
      person("y", { dateOfLeaving: d("2025-07-31") }), person("z"), person("w"),
      person("t1", { baseSalary: 150_000 }), person("t2", { baseSalary: 150_000 }),
    ] });
    await db.separation.create({ data: { companyId: "c", employeeId: "x", type: "RESIGNATION", stage: "RELIEVED", reason: "Moving", requestedOn: d("2025-06-01"), noticeDays: 0, noticeStart: d("2025-06-01"), actualLastDay: d("2025-06-20"), createdById: "u" } });
    await db.leaveType.create({ data: { id: "lt-el", companyId: "c", name: "Earned Leave", code: "EL", annualQuota: 15, isEncashable: true } });
    // X has taken the whole 2025 earned leave: nothing left to encash on exit.
    await db.leaveBalance.create({ data: { employeeId: "x", leaveTypeId: "lt-el", year: 2025, entitled: 15, used: 15 } });

    // June 2025 is calculated, approved and paid; X's and Y's slips.
    await db.payrollRun.create({ data: { id: "june", companyId: "c", month: "2025-06", status: "LOCKED", processedById: "p", approvedById: "q", approvedAt: d("2025-07-01"), paidAt: d("2025-07-02") } });
    for (const employeeId of ["x", "y"]) {
      await db.payslip.create({ data: { id: `june-${employeeId}`, payrollRunId: "june", employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20_000, totalDeductions: 300, netPay: 19_700,
        componentsJson: { lines: [{ code: "BASIC", name: "Basic", type: "EARNING", amount: 20_000 }, { code: "FINE", name: "Fine", type: "DEDUCTION", amount: 300 }] } } });
    }

    // Approved in-service encashments not yet on a payslip.
    await db.leaveEncashment.createMany({ data: [
      { id: "enc-x", companyId: "c", employeeId: "x", leaveTypeId: "lt-el", context: "IN_SERVICE", status: "APPROVED", days: 2, ratePerDay: 1_000, amount: 2_000, basisJson: { leaveYear: 2025, payMonth: "2025-06" }, requestedById: "u" },
      { id: "enc-y", companyId: "c", employeeId: "y", leaveTypeId: "lt-el", context: "IN_SERVICE", status: "APPROVED", days: 1, ratePerDay: 1_000, amount: 1_000, basisJson: { leaveYear: 2025, payMonth: "2025-07" }, requestedById: "u" },
    ] });
    // Canteen entries not billed to any payslip (June's run is settled, so June rows are arrears in July).
    await db.canteenMeal.create({ data: { id: "meal", companyId: "c", code: "LUNCH", name: "Lunch", employeeRate: 50, effectiveFrom: d("2025-01-01"), status: "APPROVED", createdById: "u" } });
    const meal = (id: string, employeeId: string, date: string, amountDue: number) => ({ id, companyId: "c", employeeId, date: d(date), mealId: "meal", mealCode: "LUNCH", quantity: 1, rate: amountDue, amount: amountDue, createdById: "u" });
    await db.canteenConsumption.createMany({ data: [meal("cc-x", "x", "2025-06-15", 150), meal("cc-y-june", "y", "2025-06-28", 40), meal("cc-y", "y", "2025-07-10", 60)] });

    // Fines: one outstanding, one lowered on appeal to 100 after 300 was recovered in June (200 to refund).
    const kase = (id: string, employeeId: string, fineAmount: number, decidedAt: string) => ({ id, companyId: "c", employeeId, caseNo: id.toUpperCase(), category: "Conduct", incidentDate: d("2025-05-01"), description: "Test case", status: "DECIDED" as const, action: "FINE" as const, fineAmount, decidedAt: d(decidedAt), createdById: "u" });
    await db.disciplinaryCase.createMany({ data: [
      kase("dc-x1", "x", 500, "2025-06-10T06:00:00Z"), kase("dc-x2", "x", 100, "2025-05-10T06:00:00Z"),
      kase("dc-y1", "y", 400, "2025-07-02T06:00:00Z"), kase("dc-y2", "y", 100, "2025-05-10T06:00:00Z"),
      kase("dc-z", "z", 300, "2025-07-01T06:00:00Z"),
    ] });
    await db.fineRecovery.createMany({ data: [
      { companyId: "c", caseId: "dc-x2", employeeId: "x", payslipId: "june-x", amount: 300 },
      { companyId: "c", caseId: "dc-y2", employeeId: "y", payslipId: "june-y", amount: 300 },
    ] });

    // Y's items were settled in an exit case (pending review); Z's exit case was rejected.
    const exitCase = (id: string, employeeId: string, status: string) => ({ id, employeeId, lastDay: d("2025-07-31"), preparedBy: "u", handover: {}, breakdown: {}, net: 0, status });
    await db.exitCase.createMany({ data: [exitCase("ec-y", "y", "PENDING"), exitCase("ec-z", "z", "REJECTED")] });
    await db.leaveEncashment.update({ where: { id: "enc-y" }, data: { exitCaseId: "ec-y" } });
    await db.canteenConsumption.updateMany({ where: { id: { in: ["cc-y", "cc-y-june"] } }, data: { exitCaseId: "ec-y" } });
    await db.fineRecovery.createMany({ data: [
      { companyId: "c", caseId: "dc-y1", employeeId: "y", exitCaseId: "ec-y", amount: 400 },
      { companyId: "c", caseId: "dc-y2", employeeId: "y", exitCaseId: "ec-y", amount: -200 },
      // Left behind on a rejected settlement: does not count as recovered.
      { companyId: "c", caseId: "dc-z", employeeId: "z", exitCaseId: "ec-z", amount: 300 },
    ] });

    // July attendance: present every day (480 minutes); W works 600 on 3 and 4 July.
    const rows = [];
    for (const employeeId of ["y", "z", "w", "t1", "t2"]) {
      for (let day = 1; day <= 31; day++) {
        const date = `2025-07-${String(day).padStart(2, "0")}`;
        const worked = employeeId === "w" && (day === 3 || day === 4) ? 600 : 480;
        rows.push({ companyId: "c", employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: worked, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: new Date(d(`${date}T03:30:00Z`).getTime() + worked * 60_000) });
      }
    }
    await db.attendanceRecord.createMany({ data: rows });
    await db.overtimeLog.createMany({ data: [
      { id: "ot-w1", companyId: "c", employeeId: "w", date: d("2025-07-03"), status: "APPROVED", actualMinutes: 60, multiplier: 1.5, otType: "WEEKDAY" },
      { id: "ot-w2", companyId: "c", employeeId: "w", date: d("2025-07-04"), status: "APPROVED", actualMinutes: 60, multiplier: 3, otType: "HOLIDAY" },
    ] });
    // Published OT rule (test value, not a legal rate): 2.5 x the ordinary rate.
    await db.statutoryRule.create({ data: { id: "r-ot", companyId: "c", kind: "OT", state: null, effectiveFrom: d("2025-01-01"), payloadJson: { rateMultiplier: 2.5, maxHoursPerDay: 2, maxHoursPerWeek: null, maxHoursPerQuarter: null }, sourceRef: "Test notification 1/2025", status: "PUBLISHED", version: 1, createdById: "u" } });
    // T1: four hours of unpaid gate pass on each of 7 to 11 July.
    for (const day of ["07", "08", "09", "10", "11"]) {
      const date = d(`2025-07-${day}`);
      await db.gatePass.create({ data: { employeeId: "t1", date, kind: "Personal", destination: "Town", reason: "Errand", expectedAt: date, status: "APPROVED", paid: false, exitAt: d(`2025-07-${day}T06:00:00Z`), returnAt: d(`2025-07-${day}T10:00:00Z`), minutes: 240 } });
    }
    await db.taxDeclaration.createMany({ data: ["t1", "t2"].map((employeeId) => ({ companyId: "c", employeeId, fy: "2025-26", regime: "NEW" as const, status: "VERIFIED" as const, itemsJson: [] })) });
  }, 240_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("settles X's encashment, canteen, fine and fine refund in F&F and does not offer them again", async () => {
    as("preparer", "HR");
    const look = async () => json(await preview(new Request("http://localhost/api/settlements/preview?code=X"), undefined));
    const pre = await look();
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    expect(pre.body.computed.recoveries.canteen).toMatchObject({ amount: 150, entryIds: ["cc-x"] });
    expect(pre.body.computed.recoveries.fines).toMatchObject({ amount: 500 });
    expect(pre.body.computed.fineRefunds).toMatchObject({ amount: 200 });
    const res = await json(await settle(send("/api/settlements", {
      action: "prepare", code: "X", receiver: "Z", pendingWork: "None", assets: "Returned", access: "Revoked", clearance: "HR-1",
      arrears: 0, overtime: 0, bonus: 0, other: 0, deductions: 0, gratuityBasis: "Not eligible", leave: 0, notice: 0, gratuity: 0,
    }), undefined));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await shared.db.exitCase.findFirstOrThrow({ where: { employeeId: "x" } });
    expect(row.breakdown).toMatchObject({ inServiceEncashment: 2_000, canteenRecovery: 150, fineRecovery: 500, fineRefund: 200 });
    expect(await shared.db.fineRecovery.count({ where: { exitCaseId: row.id } })).toBe(2);
    // While the settlement stands, the fine and the refund are settled: not offered again.
    const again = await look();
    expect(again.body.computed.recoveries.fines.amount).toBe(0);
    expect(again.body.computed.fineRefunds.amount).toBe(0);
  });

  it("runs the next payroll without paying or recovering settled items again", async () => {
    as("payroll", "HR");
    const response = await runPayroll(send("/api/payroll/run", { month: MONTH }), undefined);
    expect(response.status, await response.clone().text()).toBe(200);
    const run = (await response.json()).run as { id: string; totalsJson: { warnings?: string[] } };
    warnings = run.totalsJson.warnings ?? [];
    for (const slip of await shared.db.payslip.findMany({ where: { payrollRunId: run.id } })) slips.set(slip.employeeId, slip.componentsJson as unknown as Slip);

    // X is outside the run and settled: no stale canteen or fine refund warning.
    expect(warnings.filter((w) => /canteen/i.test(w))).toEqual([]);
    expect(warnings.filter((w) => /fine refund/i.test(w))).toEqual([]);

    // Y: the encashment, canteen and fines settled in the exit case stay out of the payslip.
    const y = slips.get("y")!;
    expect(amount(y, "LEAVE_ENC")).toBeUndefined();
    expect(amount(y, "CANTEEN")).toBeUndefined();
    expect(amount(y, "CANTEEN_ARREARS")).toBeUndefined();
    expect(amount(y, "FINE")).toBeUndefined();
    expect(amount(y, "FINE_REFUND")).toBeUndefined();
    expect(await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: "enc-y" } })).toMatchObject({ status: "APPROVED", payslipId: null, exitCaseId: "ec-y" });
    expect((await shared.db.canteenConsumption.findMany({ where: { employeeId: "y" } })).map((r) => r.payslipId)).toEqual([null, null]);
    expect(await shared.db.fineRecovery.count({ where: { employeeId: "y", payslip: { payrollRunId: run.id } } })).toBe(0);
    // Z's rows on a rejected settlement do not count: payroll recovers the fine (cap 3% of 20,000 = 600).
    expect(amount(slips.get("z")!, "FINE")).toBe(300);
  });

  it("pays overtime at least at the published OT rate, keeping a higher company multiplier", () => {
    const w = slips.get("w")!;
    expect(w.inputs.buckets.map((b) => b.multiplier)).toEqual([2.5, 3]);
    expect(w.inputs.otRule).toEqual({ rateMultiplier: 2.5, source: "rule:r-ot v1" });
    const hourly = 20_000 / DEFAULT_PAYROLL_RULES.workingDaysPerMonth / DEFAULT_PAYROLL_RULES.hoursPerDay;
    expect(amount(w, "OT_PAY")).toBe(Math.round(hourly * (2.5 + 3) * 100) / 100);
    // No overtime, no rule recorded.
    expect(slips.get("z")!.inputs.otRule).toBeUndefined();
  });

  it("leaves gate-pass deductions out of the month's taxable salary for TDS", () => {
    const t1 = slips.get("t1")!, t2 = slips.get("t2")!;
    expect(amount(t1, "GATE")).toBeGreaterThan(0);
    expect(amount(t2, "GATE")).toBeUndefined();
    // Same salary and declaration: T1's TDS is lower only because the gate-pass deduction is not taxable salary.
    expect(amount(t2, "TDS")).toBeGreaterThan(0);
    expect(amount(t1, "TDS")!).toBeLessThan(amount(t2, "TDS")!);
  });

  it("re-derives a later year's carried-forward leave when an encashment is requested, refusing an overdrawn year", async () => {
    const db = shared.db;
    await db.companySettings.create({ data: { companyId: "c2", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26, encashment: { maxDaysPerYear: 30, minBalanceAfter: 0 } } } });
    await db.user.createMany({ data: ["hr2", "admin2"].map((id) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: id === "hr2" ? "HR" as const : "ADMIN" as const, companyId: "c2", mustChangePassword: false })) });
    await db.employee.create({ data: { id: "v", companyId: "c2", employeeCode: "V", firstName: "v", lastName: "Person", email: "v@example.test", dateOfJoining: d("2019-01-01"), baseSalary: 26_000 } });
    await db.leaveType.create({ data: { id: "lt-cf", companyId: "c2", name: "Earned Leave", code: "EL", annualQuota: 15, isEncashable: true, isCarryForward: true, maxCarryForward: 30 } });
    const year = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c2")).timezone).getUTCFullYear();
    // This year's 15 days were carried forward into next year's opened balance.
    await db.leaveBalance.createMany({ data: [
      { employeeId: "v", leaveTypeId: "lt-cf", year, entitled: 15, used: 0 },
      { employeeId: "v", leaveTypeId: "lt-cf", year: year + 1, entitled: 15, carriedForward: 15, used: 0 },
    ] });
    const next = () => db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId: "v", leaveTypeId: "lt-cf", year: year + 1 } } });
    const current = () => db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId: "v", leaveTypeId: "lt-cf", year } } });
    as("hr2", "HR", "c2");
    const post = (days: number) => requestEncashment(send("/api/leave/encashments", { employeeCode: "V", leaveTypeId: "lt-cf", days }), undefined);
    const first = await post(5);
    expect(first.status, await first.clone().text()).toBe(201);
    expect(Number((await current()).pending)).toBe(5);
    expect(Number((await next()).carriedForward)).toBe(10);

    // Next year has used 24 of its 25 days: encashing 2 more would leave it at -1.
    await db.leaveBalance.update({ where: { id: (await next()).id }, data: { used: 24 } });
    const refused = await post(2);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(new RegExp(`${year + 1}`));
    expect(Number((await current()).pending)).toBe(5);
    expect(Number((await next()).carriedForward)).toBe(10);
    expect(await db.leaveEncashment.count({ where: { employeeId: "v" } })).toBe(1);
  });
});
