import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { computePayroll, ptFromSlabs, DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { professionalTax, ptPayload } from "../src/lib/statutory-rules";
import { earlierPeriodMonths } from "../src/lib/payroll/statutory";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: null, name: "User", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => null,
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll, PATCH as decidePayroll, DELETE as deleteRun } from "../src/app/api/payroll/run/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const d = (day: string) => new Date(day);
const MONTH = "2025-06";

type Line = { code: string; type: string; amount: number };
type Slip = {
  lines: Line[];
  statutory: Record<string, unknown> & { rateSource: Record<string, string> };
  employerBenefits?: { code: string; employer: number; employee: number; deducted: boolean }[];
  warnings?: string[];
  inputs: { workDates: string[]; canteenEntryIds?: string[]; leaveEncashmentIds?: string[] };
};
const amount = (slip: Slip, code: string) => slip.lines.find((l) => l.code === code)?.amount;

const PT_MH = {
  slabs: [
    { gender: "ALL", from: 0, to: 7500, amount: 0, monthOverrides: [] },
    { gender: "ALL", from: 7500, to: 10000, amount: 175, monthOverrides: [] },
    { gender: "ALL", from: 10000, to: null, amount: 210, monthOverrides: [{ month: 2, amount: 300 }] },
    { gender: "FEMALE", from: 0, to: 25000, amount: 0, monthOverrides: [] },
    { gender: "FEMALE", from: 25000, to: null, amount: 210, monthOverrides: [] },
  ],
};

describe("PT slab lookup matches the statutory helper", () => {
  it("gives the same amount as professionalTax for every boundary", () => {
    const payload = ptPayload.parse(PT_MH);
    for (const gender of ["MALE", "FEMALE", null]) {
      for (const month of [2, 6]) {
        const own = payload.slabs.filter((s) => s.gender === gender);
        const slabs = (own.length ? own : payload.slabs.filter((s) => s.gender === "ALL"))
          .map((s) => ({ from: s.from, to: s.to, amount: s.monthOverrides.find((o) => o.month === month)?.amount ?? s.amount }));
        for (const gross of [0, 7500, 7500.01, 10000, 10000.01, 25000, 25000.01, 90000]) {
          expect(ptFromSlabs(slabs, gross)).toBe(professionalTax(payload, { monthlyGross: gross, gender, month }));
        }
      }
    }
  });
  it("keeps computePayroll unchanged without the new inputs", () => {
    const input = { basic: 20000, gross: 20000, components: [], presentDays: 26, paidLeaveDays: 0, lopDays: 0, otMinutes: 0, otMultiplier: 2, lateDeduction: 0, rules: DEFAULT_PAYROLL_RULES };
    const plain = computePayroll(input);
    expect(plain.statutory).toBeUndefined();
    const sourced = computePayroll({ ...input, statutory: { baseSource: "company settings" } });
    expect(sourced.lines).toEqual(plain.lines);
    expect(sourced.statutory?.rateSource).toEqual({ pf: "company settings", esi: "company settings", pt: "company settings", lwf: "company settings", tds: "company settings" });
  });
  it("lists the earlier months of an ESI contribution period across the year end", () => {
    const periods = [{ fromMonth: 4, toMonth: 9 }, { fromMonth: 10, toMonth: 3 }];
    expect(earlierPeriodMonths(periods, "2025-06")).toEqual(["2025-04", "2025-05"]);
    expect(earlierPeriodMonths(periods, "2026-02")).toEqual(["2025-10", "2025-11", "2025-12", "2026-01"]);
    expect(earlierPeriodMonths(periods, "2025-10")).toEqual([]);
  });
});

// Stage 3 payroll engine against the real migrations: rotation and plant
// calendar, published statutory rules, canteen/benefit/encashment lines and
// their linkage, salary holds at payment, TDS from a declaration, and exact
// reversal on discard.
describe("payroll engine stage 3", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let runId = "";
  const slips = new Map<string, { id: string; json: Slip }>();

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-payroll-stage3-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Location" (id,"companyId",name,state) VALUES ('mh','c','Pune plant','MH'),('ka','c','Bengaluru plant','KA');
      INSERT INTO "ShiftType" (id,"companyId",name,code,"startTime","endTime") VALUES ('s1','c','General','GEN','09:00','18:00');
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","baseSalary","locationId",gender,"updatedAt") VALUES
        ('e1','c','E1','Rota','One','e1@example.test','2020-01-01',20000,'ka','MALE',now()),
        ('e2','c','E2','Pune','Two','e2@example.test','2020-01-01',20000,'mh','MALE',now()),
        ('e3','c','E3','Held','Three','e3@example.test','2020-01-01',20000,'ka','MALE',now()),
        ('e4','c','E4','Pune','Four','e4@example.test','2020-01-01',20000,'mh','FEMALE',now()),
        ('e5','c','E5','Esi','Five','e5@example.test','2020-01-01',25000,'ka','MALE',now()),
        ('e6','c','E6','Tax','Six','e6@example.test','2020-01-01',150000,'ka','MALE',now()),
        ('e7','c','E7','Old','Seven','e7@example.test','2020-01-01',20000,'ka','MALE',now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    const db = shared.db;

    // Everyone but e1 is present every day of June (480 minutes; 600 with OT).
    const rows = [];
    for (const employeeId of ["e2", "e3", "e4", "e5", "e6", "e7"]) {
      for (let day = 1; day <= 30; day++) {
        const date = `2025-06-${String(day).padStart(2, "0")}`;
        const worked = day === 3 && (employeeId === "e2" || employeeId === "e3") ? 600 : 480;
        rows.push({ companyId: "c", employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: worked, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: new Date(d(`${date}T03:30:00Z`).getTime() + worked * 60_000) });
      }
    }
    await db.attendanceRecord.createMany({ data: rows });
    await db.overtimeLog.createMany({ data: [
      { id: "ot-e2", companyId: "c", employeeId: "e2", date: d("2025-06-03"), status: "APPROVED", actualMinutes: 60, otType: "WEEKDAY" },
      { id: "ot-e3", companyId: "c", employeeId: "e3", date: d("2025-06-03"), status: "APPROVED", actualMinutes: 60, otType: "WEEKDAY" },
    ] });

    // e1 rotates 6 on / 1 off from Sunday 1 June: off on Saturdays, works Sundays.
    await db.shiftRotation.create({ data: { id: "rot", companyId: "c", name: "Six-one", patternJson: [{ shiftTypeId: "s1", days: 6 }, { shiftTypeId: null, days: 1 }], cycleDays: 7 } });
    await db.rotationAssignment.create({ data: { rotationId: "rot", employeeId: "e1", startDate: d("2025-06-01"), offsetDays: 0 } });
    // Paid plant holiday at the Pune plant only.
    await db.plantHoliday.create({ data: { companyId: "c", locationId: "mh", name: "Plant day", date: d("2025-06-10"), isPaid: true } });

    // Published rules (test values, not legal rates).
    const rule = (id: string, kind: string, state: string | null, payloadJson: unknown) => ({ id, companyId: "c", kind, state, effectiveFrom: d("2025-01-01"), payloadJson: payloadJson as object, sourceRef: "Test notification 1/2025", status: "PUBLISHED" as const, version: 1, createdById: "u" });
    await db.statutoryRule.createMany({ data: [
      rule("r-pf", "PF", null, { employeeRate: 10, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15000, ceilingApplies: true }),
      rule("r-esi", "ESI", null, { employeeRate: 0.75, employerRate: 3.25, grossCeiling: 21000, contributionPeriods: [{ fromMonth: 4, toMonth: 9 }, { fromMonth: 10, toMonth: 3 }] }),
      rule("r-pt", "PT", "MH", PT_MH),
      rule("r-lwf", "LWF", "MH", { employeeAmount: 12, employerAmount: 36, frequency: "HALF_YEARLY", deductionMonths: [6, 12], wageCeiling: null }),
      rule("r-mw", "MIN_WAGE", "MH", { rates: [{ industry: "Engineering", zone: "Zone I", skillCategory: "SKILLED", basicPerMonth: 15000, vdaPerMonth: 1000, basicPerDay: null, vdaPerDay: null }] }),
    ] });

    // e5 was ESI-covered in May (same contribution period).
    await db.payrollRun.create({ data: { id: "may", companyId: "c", month: "2025-05", status: "COMPLETED" } });
    await db.payslip.create({ data: { payrollRunId: "may", employeeId: "e5", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 150, netPay: 19850, componentsJson: { lines: [{ code: "ESI", name: "ESI", type: "DEDUCTION", amount: 150 }] } } });

    // Canteen (two June meals, plus one May meal left unbilled after the May
    // run completed, billed in June as arrears) and a benefit for e2.
    await db.canteenMeal.create({ data: { id: "meal", companyId: "c", code: "LUNCH", name: "Lunch", employeeRate: 25, effectiveFrom: d("2025-01-01"), status: "APPROVED", createdById: "u" } });
    await db.canteenConsumption.createMany({ data: [
      { id: "cc-1", companyId: "c", employeeId: "e2", date: d("2025-06-04"), mealId: "meal", mealCode: "LUNCH", quantity: 2, rate: 25, amount: 50, createdById: "u" },
      { id: "cc-2", companyId: "c", employeeId: "e2", date: d("2025-06-05"), mealId: "meal", mealCode: "LUNCH", quantity: 1, rate: 30, amount: 30, createdById: "u" },
      { id: "cc-may", companyId: "c", employeeId: "e2", date: d("2025-05-30"), mealId: "meal", mealCode: "LUNCH", quantity: 1, rate: 25, amount: 25, createdById: "u" },
    ] });
    await db.benefitPlan.create({ data: { id: "plan-health", companyId: "c", name: "Group health", kind: "GROUP_HEALTH", employeeMonthly: 300, employerMonthly: 700, coverFrom: d("2025-01-01") } });
    await db.benefitEnrolment.create({ data: { id: "enrol", companyId: "c", planId: "plan-health", employeeId: "e2", status: "ACTIVE", startsOn: d("2025-01-01"), employeeMonthly: 300, employerMonthly: 700, requestedById: "u" } });

    // Encashments: e2 due in June, e3 due in July.
    await db.leaveType.create({ data: { id: "el", companyId: "c", name: "Earned leave", code: "EL", isEncashable: true } });
    await db.leaveEncashment.createMany({ data: [
      { id: "enc-e2", companyId: "c", employeeId: "e2", leaveTypeId: "el", days: 2, ratePerDay: 750, amount: 1500, basisJson: { payMonth: "2025-06" }, status: "APPROVED", requestedById: "u" },
      { id: "enc-e3", companyId: "c", employeeId: "e3", leaveTypeId: "el", days: 1, ratePerDay: 750, amount: 750, basisJson: { payMonth: "2025-07" }, status: "APPROVED", requestedById: "u" },
    ] });

    // e3's June salary is held.
    await db.salaryHold.create({ data: { id: "hold-e3", companyId: "c", employeeId: "e3", month: MONTH, reason: "Documents pending", status: "HELD", requestedById: "u" } });

    // Tax declarations: e6 verified new regime, e7 old regime without a published rule.
    await db.taxDeclaration.createMany({ data: [
      { companyId: "c", employeeId: "e6", fy: "2025-26", regime: "NEW", status: "VERIFIED", itemsJson: [] },
      { companyId: "c", employeeId: "e7", fy: "2025-26", regime: "OLD", status: "SUBMITTED", itemsJson: [{ section: "80C", declared: 150000 }] },
    ] });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  const calculate = async () => {
    shared.role = "HR"; shared.sub = "u";
    const response = await call(runPayroll, send("POST", "/api/payroll/run", { month: MONTH }));
    expect(response.status, await response.clone().text()).toBe(200);
    const run = (await response.json()).run as { id: string; totalsJson: { warnings?: string[]; canteenEntriesBilled: number; leaveEncashmentsApplied: number; holdsAttached: number; statutoryOn: string } };
    runId = run.id;
    slips.clear();
    for (const slip of await shared.db.payslip.findMany({ where: { payrollRunId: run.id } })) slips.set(slip.employeeId, { id: slip.id, json: slip.componentsJson as unknown as Slip });
    return run;
  };
  const slip = (employeeId: string) => slips.get(employeeId)!.json;

  it("uses rotation week-offs and the employee's own plant holidays", async () => {
    const run = await calculate();
    expect(run.totalsJson.statutoryOn).toBe("2025-06-30");
    const rota = slip("e1").inputs.workDates;
    expect(rota).toHaveLength(26);
    expect(rota).toContain("2025-06-08"); // Sunday is a rotation working day
    expect(rota).not.toContain("2025-06-07"); // Saturday is the rotation week-off
    // Absences are materialised on rotation working days only.
    const absent = await shared.db.attendanceRecord.findMany({ where: { employeeId: "e1" }, select: { date: true } });
    expect(absent).toHaveLength(26);
    expect(absent.map((row) => row.date.toISOString().slice(0, 10))).toContain("2025-06-08");

    expect(slip("e2").inputs.workDates).not.toContain("2025-06-10"); // Pune plant holiday
    expect(slip("e2").inputs.workDates).toHaveLength(24);
    expect(slip("e3").inputs.workDates).toContain("2025-06-10"); // not a Bengaluru holiday
    expect(slip("e3").inputs.workDates).not.toContain("2025-06-08");
    expect(slip("e3").inputs.workDates).toHaveLength(25);
    const e2 = await shared.db.payslip.findUniqueOrThrow({ where: { id: slips.get("e2")!.id } });
    expect(Number(e2.lopDays)).toBe(0);
  });

  it("applies published PF, ESI, PT, LWF rules per plant state and records each source", () => {
    const e2 = slip("e2");
    expect(amount(e2, "PF")).toBe(1500); // 10% of the 15,000 ceiling
    expect(e2.statutory).toMatchObject({ state: "MH", on: "2025-06-30", pfWages: 15000, pfEmployerShare: 550, eps: 1250, edli: 75, adminCharges: 75, pt: 210, lwfEmployee: 12, lwfEmployer: 36, esiCovered: true });
    expect(e2.statutory.rateSource).toMatchObject({ pf: "rule:r-pf v1", esi: "rule:r-esi v1", pt: "rule:r-pt v1", lwf: "rule:r-lwf v1", minWage: "not checked (rule:r-mw v1)" });
    expect(amount(e2, "PT")).toBe(210);
    expect(amount(e2, "LWF")).toBe(12);
    const esiWages = e2.statutory.esiWages as number;
    expect(esiWages).toBeGreaterThan(20000); // OT is ESI wages; leave encashment is not
    expect(esiWages).toBeLessThan(21000);
    // ESI shares are rounded up to the rupee (audit M3).
    expect(amount(e2, "ESI")).toBe(Math.ceil(Math.round(esiWages * 0.75) / 100));
    expect(e2.statutory.esiEmployer).toBe(Math.ceil(Math.round(esiWages * 3.25) / 100));
    expect(e2.warnings?.some((w) => /Minimum wage not checked/.test(w))).toBe(true);

    // Female employee in Maharashtra: her own slabs.
    expect(amount(slip("e4"), "PT")).toBeUndefined();
    expect(slip("e4").statutory.rateSource.pt).toBe("rule:r-pt v1");
    // Karnataka has no PT rule: no PT (with a warning, audit M7), no LWF.
    expect(amount(slip("e3"), "PT")).toBeUndefined();
    expect(slip("e3").statutory.rateSource).toMatchObject({ pt: "not applied (no published PT rule for KA)", lwf: "company settings", minWage: "no published rule" });
    expect(slip("e3").warnings).toContainEqual(expect.stringMatching(/Professional tax not applied: no published PT rule for KA/));
    expect(amount(slip("e3"), "LWF")).toBeUndefined();
    // ESI continues for the contribution period although 25,000 is above the ceiling.
    expect(amount(slip("e5"), "ESI")).toBe(188); // 187.50 rounded up (audit M3)
    expect(slip("e5").statutory.esiCovered).toBe(true);
  });

  it("adds canteen, benefit and encashment lines and links their rows", async () => {
    const e2 = slip("e2");
    expect(amount(e2, "CANTEEN")).toBe(80);
    // The May meal was never billed (May's run is COMPLETED): June recovers it as arrears.
    expect(e2.lines.find((l) => l.code === "CANTEEN_ARREARS")).toMatchObject({ type: "DEDUCTION", amount: 25, name: "Canteen arrears (2025-05)" });
    expect(amount(e2, "BEN_ANHEALTH")).toBe(300);
    expect(e2.employerBenefits).toEqual([expect.objectContaining({ code: "BEN_ANHEALTH", employee: 300, employer: 700, deducted: true })]);
    expect(e2.lines.find((l) => l.code === "LEAVE_ENC")).toMatchObject({ type: "EARNING", amount: 1500 });
    expect(e2.statutory.pfGrossWages).toBe(20000); // encashment is not PF wages
    const slipId = slips.get("e2")!.id;
    expect((await shared.db.canteenConsumption.findMany({ orderBy: { id: "asc" } })).map((r) => [r.id, r.payslipId])).toEqual([["cc-1", slipId], ["cc-2", slipId], ["cc-may", slipId]]);
    expect(await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: "enc-e2" } })).toMatchObject({ status: "APPLIED", payslipId: slipId });
    expect(await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: "enc-e3" } })).toMatchObject({ status: "APPROVED", payslipId: null });
    expect(await shared.db.salaryHold.findUniqueOrThrow({ where: { id: "hold-e3" } })).toMatchObject({ payslipId: slips.get("e3")!.id });
  });

  it("computes TDS from the declaration and year to date, and warns for an old regime without a rule", () => {
    // 1,50,000 a month, 10 months left: projected 15,00,000; tax 97,500 on 14,25,000 → 9,750 a month.
    expect(amount(slip("e6"), "TDS")).toBe(9750);
    expect(slip("e6").statutory.rateSource.tds).toMatch(/^NEW regime · company payroll settings; verified declaration/);
    expect(slip("e7").warnings?.some((w) => /old-regime income tax rule/.test(w))).toBe(true);
    expect(slip("e7").statutory.rateSource.tds).toBe("company settings");
  });

  it("refuses to discard a run with a live statutory filing", async () => {
    await shared.db.statutoryFiling.create({ data: { id: "filing", companyId: "c", kind: "PT_RETURN", period: MONTH, state: "MH", payrollRunId: runId, fileName: "pt.csv", content: "x", fileSha256: "0".repeat(64), rowCount: 1, totalsJson: {}, generatedById: "u" } });
    const refused = await call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Recalculate after canteen fix" }));
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(/statutory filings/i);
    await shared.db.statutoryFiling.update({ where: { id: "filing" }, data: { status: "SUPERSEDED" } });
  });

  it("discards exactly what the run linked and links it again on recalculation", async () => {
    const response = await call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Recalculate after canteen fix" }));
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).discarded).toMatchObject({ payslips: 7, canteenReleased: 3, encashmentsReleased: 1, holdsReleased: 1, overtimeReleased: 2 });
    expect(await shared.db.canteenConsumption.count({ where: { payslipId: { not: null } } })).toBe(0);
    expect(await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: "enc-e2" } })).toMatchObject({ status: "APPROVED", payslipId: null });
    expect(await shared.db.salaryHold.findUniqueOrThrow({ where: { id: "hold-e3" } })).toMatchObject({ payslipId: null, status: "HELD" });
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e1" } })).toBe(0);
    expect(await shared.db.payslip.count({ where: { payrollRunId: "may" } })).toBe(1);

    const again = await calculate();
    expect(again.totalsJson).toMatchObject({ canteenEntriesBilled: 3, leaveEncashmentsApplied: 1, holdsAttached: 1 });
    expect(await shared.db.canteenConsumption.count({ where: { payslipId: slips.get("e2")!.id } })).toBe(3);
  });

  it("leaves held payslips out of the bank payment and their overtime unpaid", async () => {
    shared.role = "ADMIN"; shared.sub = "approver";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }))).status).toBe(200);
    const paid = await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "record-payment", reference: "JUN-BANK" }));
    expect(paid.status, await paid.clone().text()).toBe(200);
    const held = slips.get("e3")!.id;
    expect(await paid.json()).toEqual({ ok: true, heldPayslipIds: [held] });
    expect((await shared.db.payrollRun.findUniqueOrThrow({ where: { id: runId } })).totalsJson).toMatchObject({ heldPayslipIds: [held] });
    expect(await shared.db.overtimeLog.findUniqueOrThrow({ where: { id: "ot-e3" } })).toMatchObject({ status: "APPROVED", payableMinutes: 60, payslipId: held });
    expect(await shared.db.overtimeLog.findUniqueOrThrow({ where: { id: "ot-e2" } })).toMatchObject({ status: "PAID" });
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: "PAYROLL_PAYMENT_RECORDED", entityId: runId } });
    expect(audit.metaJson).toMatchObject({ heldPayslipIds: [held] });
  });
});
