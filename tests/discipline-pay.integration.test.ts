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
 * Disciplinary fines and suspension, and the minimum-wage check, through the
 * real payroll run route against an embedded PostgreSQL with the real
 * migrations. The tests run in order and share state.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: null, name: "User", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => null,
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll, PATCH as decidePayroll, DELETE as deleteRun } from "../src/app/api/payroll/run/route";
import { suspensionDays } from "../src/lib/discipline-pay";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const d = (day: string) => new Date(day);

type Line = { code: string; name: string; type: string; amount: number };
type Slip = {
  lines: Line[];
  warnings?: string[];
  minWage?: Record<string, unknown>;
  statutory?: { rateSource: Record<string, string>; minWage: unknown };
  suspension?: { days: string[]; countsAsLop: boolean; cases: string[]; subsistence: unknown[] };
  fineRecoveries?: { caseId: string; caseNo: string; amount: number; outstandingAfter: number }[];
};

describe("disciplinary pay and minimum wage in payroll", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  const slips = new Map<string, { id: string; lopDays: number; paidDays: number; json: Slip }>();
  let runId = "";

  const setPolicy = (data: { payrollJson?: object; disciplinePolicyJson?: object }) =>
    shared.db.companySettings.upsert({ where: { companyId: "c" }, create: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, ...data }, update: data });

  const calculate = async (month: string) => {
    shared.role = "HR"; shared.sub = "u";
    return call(runPayroll, send("POST", "/api/payroll/run", { month }));
  };
  const calculated = async (month: string) => {
    const response = await calculate(month);
    expect(response.status, await response.clone().text()).toBe(200);
    const run = (await response.json()).run as { id: string; totalsJson: Record<string, unknown> };
    runId = run.id;
    slips.clear();
    for (const slip of await shared.db.payslip.findMany({ where: { payrollRunId: run.id } }))
      slips.set(slip.employeeId, { id: slip.id, lopDays: Number(slip.lopDays), paidDays: Number(slip.paidDays), json: slip.componentsJson as unknown as Slip });
    return run;
  };
  const slip = (employeeId: string) => slips.get(employeeId)!.json;
  const lines = (employeeId: string, code: string) => slip(employeeId).lines.filter((l) => l.code === code);

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-discipline-pay-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Location" (id,"companyId",name,state,"minWageIndustry","minWageZone") VALUES ('mh','c','Pune plant','MH','Engineering','Zone I');
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","baseSalary","locationId","skillCategory","updatedAt") VALUES
        ('f1','c','F1','Fine','One','f1@example.test','2020-01-01',20000,'mh','SKILLED',now()),
        ('f2','c','F2','Fine','Two','f2@example.test','2020-01-01',20000,'mh','SKILLED',now()),
        ('s1','c','S1','Suspended','One','s1@example.test','2020-01-01',20000,'mh','SKILLED',now()),
        ('m1','c','M1','Minimum','One','m1@example.test','2020-01-01',12000,'mh','SKILLED',now()),
        ('n1','c','N1','NoSkill','One','n1@example.test','2020-01-01',20000,'mh',NULL,now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","dateOfLeaving","baseSalary","locationId","skillCategory","updatedAt") VALUES
        ('fx','c','FX','Exited','One','fx@example.test','2020-01-01','2025-06-30',20000,'mh','SKILLED',now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    const db = shared.db;

    // Present every day of June to September, except s1 while suspended
    // (1-10 June); fx left on 30 June.
    const rows = [];
    for (const employeeId of ["f1", "f2", "s1", "m1", "n1", "fx"]) {
      for (const [month, days] of [["2025-06", 30], ["2025-07", 31], ["2025-08", 31], ["2025-09", 30]] as const) {
        for (let day = 1; day <= days; day++) {
          if (employeeId === "s1" && month === "2025-06" && day <= 10) continue;
          if (employeeId === "fx" && month !== "2025-06") continue;
          const date = `${month}-${String(day).padStart(2, "0")}`;
          rows.push({ companyId: "c", employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: 480, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: d(`${date}T11:30:00Z`) });
        }
      }
    }
    await db.attendanceRecord.createMany({ data: rows });

    // Test values, not notified rates.
    await db.statutoryRule.create({ data: { id: "r-mw", companyId: "c", kind: "MIN_WAGE", state: "MH", effectiveFrom: d("2025-01-01"), sourceRef: "Test notification 1/2025", status: "PUBLISHED", version: 1, createdById: "u",
      payloadJson: { rates: [{ industry: "Engineering", zone: "Zone I", skillCategory: "SKILLED", basicPerMonth: 15000, vdaPerMonth: 1000, basicPerDay: null, vdaPerDay: null }] } } });

    const kase = (id: string, employeeId: string, data: Record<string, unknown>) => ({ id, companyId: "c", employeeId, caseNo: id.toUpperCase(), category: "Misconduct", incidentDate: d("2025-05-01"), description: "Test case", createdById: "u", ...data });
    await db.disciplinaryCase.createMany({ data: [
      kase("dc-1", "f1", { status: "DECIDED", action: "FINE", fineAmount: 1000, decidedAt: d("2025-06-15T06:00:00Z") }),
      kase("dc-2", "f2", { status: "APPEALED", action: "FINE", fineAmount: 500, decidedAt: d("2025-06-12T06:00:00Z") }),
      kase("dc-3", "f2", { status: "WITHDRAWN", action: "FINE", fineAmount: 300, decidedAt: d("2025-06-12T06:00:00Z") }),
      kase("dc-4", "f2", { status: "DECIDED", action: "FINE", fineAmount: 500, decidedAt: d("2025-07-05T06:00:00Z") }),
      kase("dc-6", "fx", { status: "DECIDED", action: "FINE", fineAmount: 200, decidedAt: d("2025-06-15T06:00:00Z") }),
      kase("dc-5", "s1", { status: "DECIDED", action: "SUSPENSION", actionFrom: d("2025-05-20"), actionTo: d("2025-06-10"), decidedAt: d("2025-05-19T06:00:00Z") }),
    ] });
    await db.disciplinaryAppeal.create({ data: { caseId: "dc-2", filedOn: d("2025-06-14"), grounds: "Disputed", status: "PENDING" } });
    // Subsistence at 50% for the first 15 days of a suspension, 75% after.
    await setPolicy({ payrollJson: { minWage: { block: true } }, disciplinePolicyJson: { suspensionSubsistence: { firstDays: 15 } } });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("blocks completing the run under the minimum-wage block policy", async () => {
    const response = await calculate("2025-06");
    expect(response.status).toBe(409);
    expect(await response.text()).toMatch(/Minimum wage policy blocks this payroll: 1 payslip\(s\).*M1 \(shortfall 4000\.00\)/);
    const failed = await shared.db.payrollRun.findFirstOrThrow({ where: { month: "2025-06" } });
    expect(failed.status).toBe("FAILED");
    expect(await shared.db.payslip.count()).toBe(0);
    expect((await call(deleteRun, send("DELETE", `/api/payroll/run?id=${failed.id}`))).status).toBe(200);
    await setPolicy({ payrollJson: {} });
  });

  it("recovers a decided fine up to the cap and skips appealed and withdrawn cases", async () => {
    const run = await calculated("2025-06");
    expect(run.totalsJson).toMatchObject({ fineRecoveries: 2, fineRefunds: 0, belowMinimumWage: 1 });
    // 3% of 20,000 wages = 600 of the 1,000 fine.
    expect(lines("f1", "FINE")).toEqual([{ code: "FINE", name: "Fine recovery: case DC-1", type: "DEDUCTION", amount: 600 }]);
    expect(slip("f1").fineRecoveries).toEqual([{ caseId: "dc-1", caseNo: "DC-1", amount: 600, outstandingAfter: 400 }]);
    expect(await shared.db.fineRecovery.findMany({ where: { caseId: "dc-1" }, select: { caseId: true, employeeId: true, payslipId: true, amount: true } }))
      .toEqual([{ caseId: "dc-1", employeeId: "f1", payslipId: slips.get("f1")!.id, amount: expect.anything() }]);
    expect(Number((await shared.db.fineRecovery.findFirstOrThrow({ where: { caseId: "dc-1" } })).amount)).toBe(600);
    expect(lines("fx", "FINE")[0].amount).toBe(200);
    // Each payslip keeps the plant the employee was at when it was calculated.
    expect((await shared.db.payslip.findMany({ where: { payrollRunId: runId }, select: { locationId: true } })).every((p) => p.locationId === "mh")).toBe(true);
    // Appeal pending, withdrawn, and a fine decided after June: nothing in June.
    expect(lines("f2", "FINE")).toEqual([]);
  });

  it("pays subsistence instead of wages on suspension days, counted from the suspension start", async () => {
    const s1 = slips.get("s1")!;
    // June has 25 working days (Sundays off); 8 of them fall in the suspension (2-7, 9-10 June).
    expect(s1.json.suspension).toMatchObject({ days: ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06", "2025-06-07", "2025-06-09", "2025-06-10"], countsAsLop: true, cases: ["DC-5"] });
    expect(s1.lopDays).toBe(8.32);
    expect(s1.paidDays).toBe(17);
    expect(lines("s1", "LOP")[0].amount).toBe(6400);
    // Per-day wage 800: 2 and 3 June are days 14 and 15 (50%), the other 6 are later days (75%).
    expect(lines("s1", "SUBSISTENCE")).toEqual([{ code: "SUBSISTENCE", name: "Subsistence allowance: case DC-5 (8 days)", type: "EARNING", amount: 4400 }]);
    const absent = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "s1", date: d("2025-06-02") } });
    expect(absent).toMatchObject({ status: "ABSENT", notes: "Suspended: disciplinary case DC-5" });
    const days = await suspensionDays(shared.db, "c", "s1", "2025-06-01", "2025-06-30");
    expect(days).toHaveLength(10);
    expect(days[0]).toEqual({ date: "2025-06-01", caseId: "dc-5", caseNo: "DC-5", dayOfSuspension: 13 });
  });

  it("checks the minimum wage per payslip and only warns", () => {
    expect(slip("m1").minWage).toMatchObject({ checked: true, source: "rule:r-mw v1", basis: "MONTHLY", required: 16000, earned: 12000, shortfall: 4000, belowMinimum: true });
    expect(slip("m1").warnings?.some((w) => /^Below minimum wage: .*shortfall 4000\.00/.test(w))).toBe(true);
    expect(slip("m1").statutory?.rateSource.minWage).toBe("rule:r-mw v1");
    expect(slip("f1").minWage).toMatchObject({ checked: true, belowMinimum: false });
    expect(slip("f1").warnings ?? []).not.toContainEqual(expect.stringMatching(/minimum wage/i));
    expect(slip("n1").minWage).toEqual({ checked: false, source: "rule:r-mw v1", reason: "the employee has no skill category",
      state: "MH", industry: "Engineering", zone: "Zone I", skillCategory: null, required: null, earned: null, shortfall: null, belowMinimum: false });
    expect(slip("n1").statutory?.minWage).toEqual(slip("n1").minWage);
    expect(slip("n1").warnings).toContain("Minimum wage not checked: the employee has no skill category (rule:r-mw v1)");
    expect(slip("n1").statutory?.rateSource.minWage).toBe("not checked (rule:r-mw v1)");
  });

  it("releases fine recoveries on discard and recomputes them", async () => {
    const response = await call(deleteRun, send("DELETE", `/api/payroll/run?id=${runId}`, { reason: "Recalculate after policy review" }));
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).discarded).toMatchObject({ finesReleased: 2 });
    expect(await shared.db.fineRecovery.count()).toBe(0);
    await calculated("2025-06");
    expect(lines("f1", "FINE")[0].amount).toBe(600);
    expect(await shared.db.payslip.count({ where: { payrollRunId: runId, locationId: "mh" } })).toBe(6);
  });

  it("blocks approval of a below-minimum run once the policy is on", async () => {
    await setPolicy({ payrollJson: { minWage: { block: true } } });
    shared.role = "ADMIN"; shared.sub = "approver";
    const refused = await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }));
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(/blocks approval: 1 payslip\(s\).*\(M1\)/);
    await setPolicy({ payrollJson: {} });
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }))).status).toBe(200);
  });

  it("recovers the balance next month and starts later fines in their own month", async () => {
    await calculated("2025-07");
    expect(lines("f1", "FINE")).toEqual([{ code: "FINE", name: "Fine recovery: case DC-1", type: "DEDUCTION", amount: 400 }]);
    expect(slip("f1").fineRecoveries).toEqual([{ caseId: "dc-1", caseNo: "DC-1", amount: 400, outstandingAfter: 0 }]);
    expect(lines("f2", "FINE")).toEqual([{ code: "FINE", name: "Fine recovery: case DC-4", type: "DEDUCTION", amount: 500 }]);
    expect(lines("s1", "SUBSISTENCE")).toEqual([]);
    const total = await shared.db.fineRecovery.aggregate({ where: { caseId: "dc-1" }, _sum: { amount: true } });
    expect(Number(total._sum.amount)).toBe(1000);
  });

  it("refunds what an appeal took off, outside the fine cap, once", async () => {
    shared.role = "ADMIN"; shared.sub = "approver";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }))).status).toBe(200);
    // DC-1 (1,000 recovered over June and July) is lowered to 700; DC-4 (500
    // recovered in July) and DC-6 (fx, exited) are set aside on appeal.
    const appeal = (caseId: string, status: string, newAction: "FINE" | "NONE") =>
      shared.db.disciplinaryAppeal.create({ data: { caseId, filedOn: d("2025-08-01"), grounds: "Appeal", status, newAction, decidedOn: d("2025-08-05") } });
    await appeal("dc-1", "MODIFIED", "FINE");
    await shared.db.disciplinaryCase.update({ where: { id: "dc-1" }, data: { fineAmount: 700 } });
    await appeal("dc-4", "UPHELD", "NONE");
    await shared.db.disciplinaryCase.update({ where: { id: "dc-4" }, data: { action: "NONE", fineAmount: null } });
    await appeal("dc-6", "UPHELD", "NONE");
    await shared.db.disciplinaryCase.update({ where: { id: "dc-6" }, data: { action: "NONE", fineAmount: null } });

    const run = await calculated("2025-08");
    expect(run.totalsJson).toMatchObject({ fineRecoveries: 0, fineRefunds: 2 });
    expect(lines("f1", "FINE_REFUND")).toEqual([{ code: "FINE_REFUND", name: "Fine refund: case DC-1 (appeal)", type: "EARNING", amount: 300 }]);
    expect(lines("f1", "FINE")).toEqual([]);
    expect(slip("f1").fineRecoveries).toEqual([{ caseId: "dc-1", caseNo: "DC-1", amount: -300, outstandingAfter: 0 }]);
    expect(lines("f2", "FINE_REFUND")).toEqual([{ code: "FINE_REFUND", name: "Fine refund: case DC-4 (appeal)", type: "EARNING", amount: 500 }]);
    // Paid on top: f1 net pay is 300 more than the same pay without the refund.
    const f1 = await shared.db.payslip.findUniqueOrThrow({ where: { id: slips.get("f1")!.id } });
    const n1 = await shared.db.payslip.findUniqueOrThrow({ where: { id: slips.get("n1")!.id } });
    expect(Number(f1.netPay) - Number(n1.netPay)).toBe(300);
    expect(Number(f1.grossEarnings) - Number(n1.grossEarnings)).toBe(300);
    const net = async (caseId: string) => Number((await shared.db.fineRecovery.aggregate({ where: { caseId }, _sum: { amount: true } }))._sum.amount ?? 0);
    expect(await net("dc-1")).toBe(700);
    expect(await net("dc-4")).toBe(0);
    // fx has exited: no slip, so the refund is a run warning for the settlement.
    expect(run.totalsJson.warnings).toContain("FX: fine refund of 200.00 for case DC-6 (appeal) is due but the employee has no payslip in this run; pay it in their settlement.");
    expect(await net("dc-6")).toBe(200);

    shared.role = "ADMIN"; shared.sub = "approver";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: runId, action: "approve" }))).status).toBe(200);
    await calculated("2025-09");
    expect(lines("f1", "FINE_REFUND")).toEqual([]);
    expect(lines("f2", "FINE_REFUND")).toEqual([]);
    expect(lines("f1", "FINE")).toEqual([]);
  });
});
