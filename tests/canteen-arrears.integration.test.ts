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
 * Canteen entries that their own month's payroll never billed are recovered
 * later as arrears, exactly once. Real migrations on an embedded PostgreSQL.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: null, name: "User", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => null,
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll, PATCH as decidePayroll } from "../src/app/api/payroll/run/route";
import { canteenArrears, canteenDeductions } from "../src/lib/canteen";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const d = (day: string) => new Date(day);
type Slip = { lines: { code: string; name: string; type: string; amount: number }[]; inputs: { canteenEntryIds?: string[]; canteenArrearsEntryIds?: string[] } };

describe("canteen arrears", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-canteen-arrears-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()),('c2','Other','C2',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","baseSalary","updatedAt") VALUES
        ('e1','c','E1','Canteen','One','e1@example.test','2020-01-01',20000,now()),
        ('e2','c','E2','Canteen','Two','e2@example.test','2020-01-01',20000,now()),
        ('x1','c2','X1','Other','One','x1@example.test','2020-01-01',20000,now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    const db = shared.db;

    const rows = [];
    for (const employeeId of ["e1", "e2"]) {
      for (const [month, days] of [["2025-06", 30], ["2025-07", 31]] as const) {
        for (let day = 1; day <= days; day++) {
          const date = `${month}-${String(day).padStart(2, "0")}`;
          rows.push({ companyId: "c", employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: 480, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: d(`${date}T11:30:00Z`) });
        }
      }
    }
    await db.attendanceRecord.createMany({ data: rows });

    // Earlier months: March has no run, April's run COMPLETED, May's is a DRAFT,
    // February's FAILED. A billed April row must never come back.
    await db.payrollRun.createMany({ data: [
      { id: "feb", companyId: "c", month: "2025-02", status: "FAILED" },
      { id: "apr", companyId: "c", month: "2025-04", status: "COMPLETED" },
      { id: "may", companyId: "c", month: "2025-05", status: "DRAFT" },
      { id: "x-apr", companyId: "c2", month: "2025-04", status: "COMPLETED" },
    ] });
    const aprSlip = await db.payslip.create({ data: { payrollRunId: "apr", employeeId: "e1", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 10, netPay: 19990, componentsJson: {} } });
    await db.canteenMeal.create({ data: { id: "meal", companyId: "c", code: "LUNCH", name: "Lunch", employeeRate: 10, effectiveFrom: d("2025-01-01"), status: "APPROVED", createdById: "u" } });
    await db.canteenMeal.create({ data: { id: "meal2", companyId: "c2", code: "LUNCH", name: "Lunch", employeeRate: 10, effectiveFrom: d("2025-01-01"), status: "APPROVED", createdById: "u" } });
    const entry = (id: string, employeeId: string, date: string, amount: number, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeId, date: d(date), mealId: "meal", mealCode: "LUNCH", quantity: 1, rate: amount, amount, createdById: "u", ...extra });
    await db.canteenConsumption.createMany({ data: [
      entry("feb-1", "e1", "2025-02-10", 5),
      entry("mar-1", "e1", "2025-03-10", 10),
      entry("apr-1", "e1", "2025-04-10", 20),
      entry("apr-billed", "e1", "2025-04-11", 40, { payslipId: aprSlip.id }),
      entry("may-1", "e1", "2025-05-10", 80),
      entry("apr-2", "e2", "2025-04-12", 15),
      entry("jun-1", "e1", "2025-06-10", 30),
      entry("x-apr", "x1", "2025-04-10", 99, { companyId: "c2", mealId: "meal2" }),
    ] });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("picks up only unbilled rows of earlier months whose run is settled or missing", async () => {
    const arrears = await shared.db.$transaction((tx) => canteenArrears(tx, "c", d("2025-06-01")));
    // March (no run) and April (completed); not February (failed: its rerun bills it), not May (draft), not the billed row.
    expect(arrears.get("e1")).toEqual({ amount: 30, entryIds: ["mar-1", "apr-1"], months: ["2025-03", "2025-04"] });
    expect(arrears.get("e2")).toEqual({ amount: 15, entryIds: ["apr-2"], months: ["2025-04"] });
    expect(arrears.size).toBe(2);
    // The month's own rows are unchanged.
    const june = await shared.db.$transaction((tx) => canteenDeductions(tx, "c", d("2025-06-01"), d("2025-06-30")));
    expect(june.get("e1")).toEqual({ amount: 30, entryIds: ["jun-1"] });
  });

  it("bills arrears on their own payslip line, once", async () => {
    // May is a DRAFT, so June runs out of sequence: an administrator override (audit L2).
    shared.role = "ADMIN"; shared.sub = "u";
    const response = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-06", force: true, reason: "May payroll is still a draft" }));
    expect(response.status, await response.clone().text()).toBe(200);
    const run = (await response.json()).run as { id: string; totalsJson: { canteenEntriesBilled: number } };
    expect(run.totalsJson.canteenEntriesBilled).toBe(4);
    const e1 = await shared.db.payslip.findFirstOrThrow({ where: { payrollRunId: run.id, employeeId: "e1" } });
    const json = e1.componentsJson as unknown as Slip;
    expect(json.lines.filter((l) => l.code.startsWith("CANTEEN"))).toEqual([
      { code: "CANTEEN", name: "Canteen", type: "DEDUCTION", amount: 30 },
      { code: "CANTEEN_ARREARS", name: "Canteen arrears (2025-03, 2025-04)", type: "DEDUCTION", amount: 30 },
    ]);
    expect(json.inputs.canteenArrearsEntryIds).toEqual(["mar-1", "apr-1"]);
    expect(json.inputs.canteenEntryIds).toEqual(["jun-1", "mar-1", "apr-1"]);
    const stamped = await shared.db.canteenConsumption.findMany({ where: { companyId: "c" }, orderBy: { id: "asc" }, select: { id: true, payslipId: true } });
    expect(Object.fromEntries(stamped.map((r) => [r.id, r.payslipId === e1.id ? "june" : r.payslipId ? "other" : null]))).toEqual({
      "apr-1": "june", "apr-2": "other", "apr-billed": "other", "feb-1": null, "jun-1": "june", "mar-1": "june", "may-1": null,
    });

    // Approve June; July has nothing left to bill from those months.
    shared.role = "ADMIN"; shared.sub = "approver";
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: run.id, action: "approve" }))).status).toBe(200);
    const july = await shared.db.$transaction((tx) => canteenArrears(tx, "c", d("2025-07-01")));
    expect(july.size).toBe(0); // May is still a draft, February failed
    shared.role = "HR"; shared.sub = "u";
    const next = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-07" }));
    expect(next.status, await next.clone().text()).toBe(200);
    const nextRun = (await next.json()).run as { id: string; totalsJson: { canteenEntriesBilled: number } };
    expect(nextRun.totalsJson.canteenEntriesBilled).toBe(0);
    const julyE1 = (await shared.db.payslip.findFirstOrThrow({ where: { payrollRunId: nextRun.id, employeeId: "e1" } })).componentsJson as unknown as Slip;
    expect(julyE1.lines.filter((l) => l.code.startsWith("CANTEEN"))).toEqual([]);
  });
});
