import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Canteen rates (CANTEEN_POLICY approvals) and consumption against a real
 * embedded PostgreSQL. Auth is mocked at the session boundary; approvals are
 * decided through the engine. The tests run in order and share state.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/canteen-policy";
import { canteenDeductions, normalizeCsvDate, parseCanteenCsv, resolveMealRate } from "../src/lib/canteen";
import { GET as listMeals, POST as proposeMeal } from "../src/app/api/canteen/meals/route";
import { PATCH as actOnMeal } from "../src/app/api/canteen/meals/[id]/route";
import { GET as listConsumption, POST as recordMeal } from "../src/app/api/canteen/consumption/route";
import { DELETE as deleteEntry } from "../src/app/api/canteen/consumption/[id]/route";
import { POST as importCsv } from "../src/app/api/canteen/consumption/import/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const d = (value: string) => new Date(`${value}T00:00:00.000Z`);
const iso = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_PLANT: Who = { sub: "u-hrp", role: "HR", employeeId: "e-hrp" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

const propose = async (who: Who, body: Record<string, unknown>) => { as(who); return proposeMeal(send("POST", "/api/canteen/meals", body), undefined); };
/** Propose as HR and approve as ADMIN; returns the meal id. */
async function approvedRate(body: Record<string, unknown>) {
  const res = await propose(HR, { name: "Lunch", ...body });
  expect(res.status).toBe(201);
  const { meal } = await res.json();
  await decide(ADMIN, meal.approvalRequestId, "APPROVE");
  return meal.id as string;
}
const record = async (who: Who, body: Record<string, unknown>) => { as(who); return recordMeal(send("POST", "/api/canteen/consumption", body), undefined); };
const meal = (id: string) => shared.db.canteenMeal.findUniqueOrThrow({ where: { id } });

describe("canteen rates and consumption", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-canteen-test-"));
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

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [{ id: "loc-a", companyId: "c", name: "Plant A" }, { id: "loc-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrp", "HR"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, locationId: string | null, joined = "2019-01-01", companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date(joined), userId, locationId });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin", "loc-a"), employee("e-hr", "u-hr", "loc-a"), employee("e-hrp", "u-hrp", "loc-a"),
      employee("e-emp", "u-emp", "loc-a"), employee("e-emp2", "u-emp2", "loc-b"), employee("e-nop", null, null), employee("e-late", null, "loc-a", "2026-02-01"),
      employee("e2-x", "u2-admin", null, "2019-01-01", "c2"),
    ] });
    await db.userPlantAccess.create({ data: { userId: "u-hrp", locationId: "loc-a" } });
  }, 180_000);

  beforeEach(() => as(ADMIN));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let allJan = "";
  let allMar = "";
  let plantA = "";

  it("approves proposed rates, per plant, before they can be used", async () => {
    expect((await propose(EMP, { code: "LUNCH", name: "Lunch", employeeRate: 40, effectiveFrom: "2026-01-01" })).status).toBe(403);
    expect((await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: -1, effectiveFrom: "2026-01-01" })).status).toBe(400);
    expect((await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: 40, effectiveFrom: "2026-02-01", effectiveTo: "2026-01-31" })).status).toBe(400);
    expect((await propose(HR, { code: "bad code!", name: "Lunch", employeeRate: 40, effectiveFrom: "2026-01-01" })).status).toBe(400);
    // Plant-limited HR may set rates only for their own plants.
    expect((await propose(HR_PLANT, { code: "LUNCH", name: "Lunch", employeeRate: 40, effectiveFrom: "2026-01-01" })).status).toBe(403);
    expect((await propose(HR_PLANT, { code: "LUNCH", name: "Lunch", employeeRate: 40, locationId: "loc-b", effectiveFrom: "2026-01-01" })).status).toBe(404);

    const res = await propose(HR, { code: "lunch", name: "Lunch", employeeRate: 40, employerSubsidy: 20, effectiveFrom: "2026-01-01" });
    expect(res.status).toBe(201);
    const proposed = (await res.json()).meal;
    expect(proposed).toMatchObject({ code: "LUNCH", status: "PENDING", locationId: null, employeeRate: 40, employerSubsidy: 20 });
    // Not usable until approved.
    expect((await record(HR, { employeeId: "e-emp2", date: "2026-02-10", mealCode: "LUNCH" })).status).toBe(409);
    as(EMP);
    expect((await (await listMeals(send("GET", "/api/canteen/meals"), undefined)).json()).meals).toHaveLength(0);
    await expect(decide(HR, proposed.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 403 }); // the proposer cannot approve
    await decide(ADMIN, proposed.approvalRequestId, "APPROVE");
    allJan = proposed.id;
    expect((await meal(allJan)).status).toBe("APPROVED");
    as(EMP);
    expect((await (await listMeals(send("GET", "/api/canteen/meals"), undefined)).json()).meals.map((m: { id: string }) => m.id)).toEqual([allJan]);

    const plantRes = await propose(HR_PLANT, { code: "LUNCH", name: "Lunch (Plant A)", employeeRate: 30, locationId: "loc-a", effectiveFrom: "2026-01-01" });
    expect(plantRes.status).toBe(201);
    const plantMeal = (await plantRes.json()).meal;
    await decide(ADMIN, plantMeal.approvalRequestId, "APPROVE");
    plantA = plantMeal.id;
  });

  it("prices meals by the rate effective on the date for the employee's plant", async () => {
    const lunch = async (employeeId: string, date: string, quantity = 1) => {
      const res = await record(HR, { employeeId, date, mealCode: "LUNCH", quantity });
      expect(res.status).toBe(201);
      return (await res.json()).entry as { rate: number; amount: number; mealId: string };
    };
    expect(await lunch("e-emp", "2026-02-10", 2)).toMatchObject({ rate: 30, amount: 60, mealId: plantA }); // plant beats all-plants
    expect(await lunch("e-emp2", "2026-02-10")).toMatchObject({ rate: 40, amount: 40, mealId: allJan });
    expect(await lunch("e-nop", "2026-02-10")).toMatchObject({ rate: 40, mealId: allJan }); // no plant: all-plants rate

    // A new all-plants rate closes the old one the day before it starts.
    allMar = await approvedRate({ code: "LUNCH", employeeRate: 45, effectiveFrom: "2026-03-01" });
    expect(iso((await meal(allJan)).effectiveTo)).toBe("2026-02-28");
    expect((await meal(plantA)).effectiveTo).toBeNull(); // another plant's rate is untouched
    expect(await lunch("e-emp2", "2026-02-20")).toMatchObject({ rate: 40, mealId: allJan });
    expect(await lunch("e-emp2", "2026-03-05")).toMatchObject({ rate: 45, mealId: allMar });
    expect(await lunch("e-emp", "2026-03-05")).toMatchObject({ rate: 30, mealId: plantA });
    expect((await resolveMealRate(shared.db, "c", "LUNCH", d("2025-12-31"), null))).toBeNull();
    expect((await record(HR, { employeeId: "e-emp2", date: "2025-12-31", mealCode: "LUNCH" })).status).toBe(409); // before any rate
  });

  it("refuses overlapping approved rates and rates that would re-price recorded meals", async () => {
    // Starts before the approved March rate and runs into it.
    expect((await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: 41, effectiveFrom: "2026-02-15" })).status).toBe(409);
    // Two proposals from the same day: the second approval clashes with the first.
    const first = (await (await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: 50, effectiveFrom: "2026-04-01" })).json()).meal;
    const second = (await (await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: 55, effectiveFrom: "2026-04-01" })).json()).meal;
    await decide(ADMIN, first.approvalRequestId, "APPROVE");
    expect(iso((await meal(allMar)).effectiveTo)).toBe("2026-03-31");
    await expect(decide(ADMIN, second.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect((await meal(second.id)).status).toBe("PENDING");
    await decide(ADMIN, second.approvalRequestId, "REJECT", "Duplicate");
    expect((await meal(second.id)).status).toBe("REJECTED");

    // A short-term rate from 4 March would re-price the 5 March meal already recorded at the March rate.
    const festival = (await (await propose(HR, { code: "LUNCH", name: "Lunch", employeeRate: 35, effectiveFrom: "2026-03-04", effectiveTo: "2026-03-20" })).json()).meal;
    await expect(decide(ADMIN, festival.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already recorded/) });
    expect(iso((await meal(allMar)).effectiveTo)).toBe("2026-03-31");
  });

  it("rejects and cancels rate proposals", async () => {
    const dinner = (await (await propose(HR, { code: "DINNER", name: "Dinner", employeeRate: 50, effectiveFrom: "2026-01-01" })).json()).meal;
    as(EMP);
    expect((await actOnMeal(send("PATCH", `/api/canteen/meals/${dinner.id}`, { action: "cancel", reason: "x" }), ctx(dinner.id))).status).toBe(403);
    as(HR);
    const cancelled = await actOnMeal(send("PATCH", `/api/canteen/meals/${dinner.id}`, { action: "cancel", reason: "Wrong rate" }), ctx(dinner.id));
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).meal.status).toBe("CANCELLED");
    expect((await actOnMeal(send("PATCH", `/api/canteen/meals/${dinner.id}`, { action: "cancel", reason: "Again" }), ctx(dinner.id))).status).toBe(409);
    const again = (await (await propose(HR, { code: "DINNER", name: "Dinner", employeeRate: 50, effectiveFrom: "2026-01-01" })).json()).meal;
    await decide(ADMIN, again.approvalRequestId, "REJECT", "Not this year");
    expect((await meal(again.id)).status).toBe("REJECTED");
    expect((await record(HR, { employeeId: "e-emp", date: "2026-02-10", mealCode: "DINNER" })).status).toBe(409);
  });

  it("validates entries and scopes who may record and see them", async () => {
    expect((await record(EMP, { employeeId: "e-emp", date: "2026-02-11", mealCode: "LUNCH" })).status).toBe(403);
    expect((await record(HR, { employeeId: "e-emp", date: "2099-01-01", mealCode: "LUNCH" })).status).toBe(400);
    expect((await record(HR, { employeeId: "e-late", date: "2026-01-15", mealCode: "LUNCH" })).status).toBe(400); // before joining
    expect((await record(HR, { employeeId: "e-emp", date: "2026-02-10", mealCode: "LUNCH" })).status).toBe(409); // already recorded
    expect((await record(HR, { employeeId: "e-emp", date: "2026-02-11", mealCode: "LUNCH", quantity: 0 })).status).toBe(400);
    expect((await record(HR_PLANT, { employeeId: "e-emp2", date: "2026-02-11", mealCode: "LUNCH" })).status).toBe(404); // other plant
    expect((await record(HR_PLANT, { employeeId: "e-emp", date: "2026-02-11", mealCode: "LUNCH" })).status).toBe(201);
    as({ sub: "u2-admin", role: "ADMIN", employeeId: "e2-x", companyId: "c2" });
    expect((await recordMeal(send("POST", "/api/canteen/consumption", { employeeId: "e-emp", date: "2026-02-12", mealCode: "LUNCH" }), undefined)).status).toBe(404);

    as(EMP);
    const mine = await (await listConsumption(send("GET", "/api/canteen/consumption?month=2026-02"), undefined)).json();
    expect(mine.entries.every((e: { employee: { id: string } }) => e.employee.id === "e-emp")).toBe(true);
    expect(mine.summary).toEqual([expect.objectContaining({ entries: 2, meals: 3, amount: 90, billed: 0, unbilled: 90 })]);
    expect(mine.viewer.canRecord).toBe(false);
    as(HR_PLANT);
    const plant = await (await listConsumption(send("GET", "/api/canteen/consumption?month=2026-02"), undefined)).json();
    expect(plant.summary.map((s: { employee: { id: string } }) => s.employee.id)).toEqual(["e-emp"]);
    as(HR);
    const all = await (await listConsumption(send("GET", "/api/canteen/consumption?month=2026-02"), undefined)).json();
    expect(all.summary.map((s: { employee: { id: string } }) => s.employee.id).sort()).toEqual(["e-emp", "e-emp2", "e-nop"]);
    expect(all.totals).toEqual({ meals: 6, amount: 210 }); // 60 + 30 + 40 + 40 + 40
    expect((await listConsumption(send("GET", "/api/canteen/consumption?month=2026-13"), undefined)).status).toBe(400);
  });

  it("refuses writes into processed payroll months and deletes only unbilled open entries", async () => {
    const may = (await (await record(HR, { employeeId: "e-emp2", date: "2026-05-10", mealCode: "LUNCH" })).json()).entry;
    expect(may.amount).toBe(50);
    await shared.db.payrollRun.create({ data: { id: "run-may", companyId: "c", month: "2026-05", status: "COMPLETED" } });
    expect((await record(HR, { employeeId: "e-emp2", date: "2026-05-11", mealCode: "LUNCH" })).status).toBe(409);
    as(HR);
    expect((await deleteEntry(send("DELETE", `/api/canteen/consumption/${may.id}`), ctx(may.id))).status).toBe(409);
    // A rate cannot be proposed into a processed month either.
    expect((await propose(HR, { code: "TEA", name: "Tea", employeeRate: 5, effectiveFrom: "2026-05-01" })).status).toBe(409);

    const open = (await (await record(HR, { employeeId: "e-emp2", date: "2026-06-01", mealCode: "LUNCH" })).json()).entry;
    as(EMP);
    expect((await deleteEntry(send("DELETE", `/api/canteen/consumption/${open.id}`), ctx(open.id))).status).toBe(403);
    as(HR_PLANT);
    expect((await deleteEntry(send("DELETE", `/api/canteen/consumption/${open.id}`), ctx(open.id))).status).toBe(404);
    as(HR);
    expect((await deleteEntry(send("DELETE", `/api/canteen/consumption/${open.id}`), ctx(open.id))).status).toBe(200);
    expect(await shared.db.canteenConsumption.findUnique({ where: { id: open.id } })).toBeNull();
    expect(await shared.db.auditLog.count({ where: { entityId: open.id, action: "CANTEEN_CONSUMPTION_DELETED" } })).toBe(1);

    // Billed to a payslip (June payroll still a draft): no delete.
    const billed = (await (await record(HR, { employeeId: "e-emp2", date: "2026-06-02", mealCode: "LUNCH" })).json()).entry;
    await shared.db.payrollRun.create({ data: { id: "run-jun", companyId: "c", month: "2026-06", status: "DRAFT" } });
    const slip = await shared.db.payslip.create({ data: { payrollRunId: "run-jun", employeeId: "e-emp2", workedDays: 30, paidDays: 30, lopDays: 0, grossEarnings: 1000, totalDeductions: 50, netPay: 950, componentsJson: {} } });
    await shared.db.canteenConsumption.update({ where: { id: billed.id }, data: { payslipId: slip.id } });
    as(HR);
    expect((await deleteEntry(send("DELETE", `/api/canteen/consumption/${billed.id}`), ctx(billed.id))).status).toBe(409);
  });

  it("imports a CSV partially, reporting each refused row", async () => {
    const csv = [
      "employeeCode,date,mealCode,quantity",
      "E-EMP,2026-06-03,LUNCH,1", // 2: ok, plant A rate 30
      "e-emp2,03-06-2026,lunch,2", // 3: ok, all-plants April rate 50 x 2
      "NOPE,2026-06-03,LUNCH,1", // 4: unknown employee
      "E-EMP,2026-06-03,LUNCH,1", // 5: repeats line 2
      "E-EMP,2026-06-04,SNACK,1", // 6: no rate
      "E-EMP,2026-05-15,LUNCH,1", // 7: May payroll completed
      "E-EMP,someday,LUNCH,1", // 8: bad date
      "E-EMP2,2026-06-02,LUNCH,1", // 9: already recorded
      "E-EMP,2026-06-05,LUNCH,0", // 10: bad quantity
      "E-EMP,2026-02-30,LUNCH,1", // 11: not a real date
      "",
    ].join("\r\n");
    as(EMP);
    expect((await importCsv(send("POST", "/api/canteen/consumption/import", { csv }), undefined)).status).toBe(403);
    as(HR);
    const res = await importCsv(send("POST", "/api/canteen/consumption/import", { csv, fileName: "june.csv" }), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toEqual({ imported: 2, failed: 8, amount: 130 });
    expect(body.errors.map((e: { line: number }) => e.line)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(body.errors.find((e: { line: number }) => e.line === 7).error).toMatch(/2026-05/);
    const rows = await shared.db.canteenConsumption.findMany({ where: { source: "IMPORT" }, orderBy: { employeeId: "asc" } });
    expect(rows.map((r) => [r.employeeId, iso(r.date), r.quantity, Number(r.rate), Number(r.amount)])).toEqual([["e-emp", "2026-06-03", 1, 30, 30], ["e-emp2", "2026-06-03", 2, 50, 100]]);
    // Plant-limited HR cannot import for another plant's employee.
    as(HR_PLANT);
    const limited = await (await importCsv(send("POST", "/api/canteen/consumption/import", { csv: "E-EMP2,2026-06-08,LUNCH,1" }), undefined)).json();
    expect(limited.summary.imported).toBe(0);
    expect(limited.errors[0].error).toMatch(/not found/);
    expect((await importCsv(send("POST", "/api/canteen/consumption/import", { csv: "code,date\n" }), undefined)).status).toBe(400);
  });

  it("gives payroll the unbilled consumption of the month per employee", async () => {
    const june = await shared.db.$transaction((tx) => canteenDeductions(tx, "c", d("2026-06-01"), new Date("2026-06-30T23:59:59.999Z")));
    expect(june.get("e-emp")?.amount).toBe(30);
    expect(june.get("e-emp2")).toEqual({ amount: 100, entryIds: [expect.any(String)] }); // the billed 2 June entry is excluded
    const feb = await shared.db.$transaction((tx) => canteenDeductions(tx, "c", d("2026-02-01"), d("2026-02-28")));
    expect(feb.get("e-emp")).toMatchObject({ amount: 90 });
    expect(feb.get("e-emp")?.entryIds).toHaveLength(2);
    expect((await shared.db.$transaction((tx) => canteenDeductions(tx, "c2", d("2026-06-01"), d("2026-06-30")))).size).toBe(0);
  });

  it("parses CSV dates and headers", () => {
    expect(normalizeCsvDate("3/6/2026")).toBe("2026-06-03");
    expect(normalizeCsvDate("2026-06-03")).toBe("2026-06-03");
    const parsed = parseCanteenCsv("\uFEFFemployeeCode;date;mealCode;quantity\nA1;2026-06-01;lunch;\n");
    expect(parsed).toEqual({ rows: [{ line: 2, employeeCode: "A1", date: "2026-06-01", mealCode: "LUNCH", quantity: 1 }], errors: [] });
  });
});
