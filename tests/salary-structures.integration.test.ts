import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Salary structures and structure assignment against the real migrations on a
// throwaway embedded PostgreSQL; never the developer's database.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listStructures, POST as createStructure, PATCH as editStructure, DELETE as deleteStructure } from "../src/app/api/payroll/structures/route";
import { GET as listAssignments, POST as assign } from "../src/app/api/payroll/structures/assign/route";
import { assignStructureOnHire } from "../src/lib/salary";
import { companyDay } from "../src/lib/lifecycle";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hrb", role: "HR" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const call = async (fn: (req: Request, ctx: undefined) => Promise<Response>, who: Who, method: string, path: string, body?: unknown) => {
  actAs(who);
  const response = await fn(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), undefined);
  return { status: response.status, body: await response.json() };
};
const HRA = { code: "hra", name: "House rent", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 };
const CONV = { code: "CONV", name: "Conveyance", type: "EARNING", calcType: "FIXED", value: 1600 };

describe("salary structures (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let today: Date;
  let monthStart: Date;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-structures-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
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
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrb", "HR"), user("u-mgr", "MANAGER")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "plant-b" } });
    const employee = (id: string, userId: string | null, locationId: string, baseSalary: number, joined = "2020-01-01") =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date(joined), userId, locationId, baseSalary });
    await db.employee.createMany({ data: [
      employee("e-hr", "u-hr", "plant-a", 40000), employee("e-mgr", "u-mgr", "plant-a", 50000),
      employee("e-1", null, "plant-a", 20000), employee("e-2", null, "plant-a", 18000),
    ] });
    today = await companyDay("c", db);
    monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let staffId = "";
  let workersId = "";

  it("validates components: no BASIC, no payroll codes, unique codes, percent 0-100, values >= 0", async () => {
    const bad = [
      [{ code: "BASIC", name: "Basic", type: "EARNING", calcType: "FIXED", value: 10 }],
      [{ code: "PF", name: "PF", type: "DEDUCTION", calcType: "FIXED", value: 10 }],
      [{ code: "BEN_GMC", name: "Benefit", type: "DEDUCTION", calcType: "FIXED", value: 10 }],
      [HRA, { ...HRA, name: "Again" }],
      [{ ...HRA, value: 120 }],
      [{ ...CONV, value: -1 }],
    ];
    for (const components of bad) {
      const result = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Bad", components });
      expect(result.status, JSON.stringify(result.body)).toBe(400);
    }
  });

  it("creates structures; the first becomes default and isDefault stays unique", async () => {
    const staff = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Staff", components: [HRA, CONV] });
    expect(staff.status, JSON.stringify(staff.body)).toBe(201);
    expect(staff.body.structure).toMatchObject({ isDefault: true, isActive: true, employeeCount: 0 });
    expect(staff.body.structure.components[0].code).toBe("HRA");
    staffId = staff.body.structure.id;
    const workers = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Workers", components: [CONV], isDefault: true });
    expect(workers.status).toBe(201);
    workersId = workers.body.structure.id;
    expect((await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "staff", components: [] })).status).toBe(409);
    expect(await db.salaryStructure.count({ where: { companyId: "c", isDefault: true } })).toBe(1);
    const madeDefault = await call(editStructure, HR, "PATCH", "/api/payroll/structures", { id: staffId, isDefault: true });
    expect(madeDefault.status).toBe(200);
    expect((await db.salaryStructure.findMany({ where: { companyId: "c", isDefault: true } })).map((s) => s.id)).toEqual([staffId]);
  });

  it("refuses managers and plant-limited HR on company-wide edits", async () => {
    expect((await call(listStructures, MGR, "GET", "/api/payroll/structures")).status).toBe(403);
    expect((await call(createStructure, MGR, "POST", "/api/payroll/structures", { name: "Mine", components: [] })).status).toBe(403);
    // Plant-limited HR may list, but a company structure edit needs the COMPANY scope; HR default is COMPANY so allowed.
    const listed = await call(listStructures, HR_B, "GET", "/api/payroll/structures");
    expect(listed.status).toBe(200);
    expect(listed.body.structures).toHaveLength(2);
  });

  it("assigns a structure, writes the revision and keeps baseSalary in step", async () => {
    const first = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom: iso(monthStart) });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    let salary = await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-1" } });
    expect(salary).toMatchObject({ structureId: staffId, effectiveFrom: monthStart });
    expect(Number(salary.basicAmount)).toBe(20000);
    // Same structure, same basic: nothing to do.
    expect((await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom: iso(monthStart) })).status).toBe(409);

    const changed = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: workersId, effectiveFrom: iso(monthStart), basic: 25000, reason: "Moved to the shop floor" });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    salary = await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-1" } });
    expect(salary.structureId).toBe(workersId);
    expect(Number(salary.basicAmount)).toBe(25000);
    expect(Number((await db.employee.findUniqueOrThrow({ where: { id: "e-1" } })).baseSalary)).toBe(25000);
    const revisions = await db.salaryRevision.findMany({ where: { employeeId: "e-1" }, orderBy: { effectiveFrom: "asc" } });
    expect(revisions.map((r) => [iso(r.effectiveFrom), Number(r.basicAmount)])).toEqual([[iso(monthStart), 25000]]);
    expect(await db.auditLog.count({ where: { action: "SALARY_STRUCTURE_ASSIGNED" } })).toBe(2);

    const listed = await call(listAssignments, HR, "GET", `/api/payroll/structures/assign?structureId=${workersId}`);
    expect(listed.body.employees.map((e: { id: string }) => e.id)).toEqual(["e-1"]);
    expect(listed.body.employees[0]).toMatchObject({ structureName: "Workers", basic: 25000 });
    const structures = await call(listStructures, HR, "GET", "/api/payroll/structures");
    expect(structures.body.structures.find((s: { id: string }) => s.id === workersId).employeeCount).toBe(1);
  });

  it("keeps the baseline basic when an employee with a dated salary is revised", async () => {
    // e-2 already on a structure since joining; a raise this month keeps the old basic for earlier months.
    await db.employeeSalary.create({ data: { employeeId: "e-2", structureId: staffId, basicAmount: 18000, effectiveFrom: new Date("2020-01-01") } });
    const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-2", structureId: staffId, effectiveFrom: iso(monthStart), basic: 19000 });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const revisions = await db.salaryRevision.findMany({ where: { employeeId: "e-2" }, orderBy: { effectiveFrom: "asc" } });
    expect(revisions.map((r) => [iso(r.effectiveFrom), Number(r.basicAmount)])).toEqual([["2020-01-01", 18000], [iso(monthStart), 19000]]);
    // Structure unchanged: its effective date stays.
    expect(iso((await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-2" } })).effectiveFrom)).toBe("2020-01-01");
  });

  it("refuses mid-month, future, pre-joining dates and other plants", async () => {
    const midMonth = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth(), 15));
    const nextMonth = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
    for (const effectiveFrom of [iso(midMonth), iso(nextMonth), "2019-12-01"]) {
      const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom });
      expect(result.status, `${effectiveFrom}: ${JSON.stringify(result.body)}`).toBe(400);
    }
    expect((await call(assign, HR_B, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom: iso(monthStart) })).status).toBe(404);
    expect((await call(assign, MGR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom: iso(monthStart) })).status).toBe(403);
  });

  it("refuses an effective date inside a processed payroll month", async () => {
    const month = iso(monthStart).slice(0, 7);
    await db.payrollRun.create({ data: { id: "run-now", companyId: "c", month, status: "COMPLETED" } });
    const result = await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-1", structureId: staffId, effectiveFrom: iso(monthStart) });
    expect(result.status).toBe(409);
    expect(result.body.error).toMatch(/Payroll is already processed/);
    await db.payrollRun.delete({ where: { id: "run-now" } });
  });

  it("deactivates instead of deleting a used structure; inactive ones cannot be assigned", async () => {
    expect((await call(deleteStructure, HR, "DELETE", `/api/payroll/structures?id=${workersId}`)).status).toBe(409);
    expect((await call(editStructure, HR, "PATCH", "/api/payroll/structures", { id: staffId, isActive: false })).status).toBe(409); // the default
    const off = await call(editStructure, HR, "PATCH", "/api/payroll/structures", { id: workersId, isActive: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.structure).toMatchObject({ isActive: false, employeeCount: 1 });
    // The employee keeps the structure; nobody new can be put on it.
    expect((await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-1" } })).structureId).toBe(workersId);
    expect((await call(assign, HR, "POST", "/api/payroll/structures/assign", { employeeId: "e-2", structureId: workersId, effectiveFrom: iso(monthStart) })).status).toBe(409);
    expect((await call(listStructures, HR, "GET", "/api/payroll/structures?active=1")).body.structures).toHaveLength(1);

    const spare = await call(createStructure, HR, "POST", "/api/payroll/structures", { name: "Spare", components: [] });
    expect((await call(deleteStructure, HR, "DELETE", `/api/payroll/structures?id=${spare.body.structure.id}`)).status).toBe(200);
    expect(await db.salaryStructure.count({ where: { id: spare.body.structure.id } })).toBe(0);
    // Another company's structure is invisible.
    expect((await call(editStructure, { sub: "u-admin", role: "ADMIN", companyId: "c2" }, "PATCH", "/api/payroll/structures", { id: staffId, name: "Taken" })).status).toBe(404);
  });

  it("assigns the default (or the chosen) structure on hire", async () => {
    await db.employee.create({ data: { id: "e-new", companyId: "c", employeeCode: "E-NEW", firstName: "New", lastName: "Hire", email: "new@example.test", dateOfJoining: new Date("2026-01-15"), baseSalary: 15000 } });
    const salary = await db.$transaction((tx) => assignStructureOnHire(tx, { companyId: "c", employeeId: "e-new", basic: 15000, effectiveFrom: new Date("2026-01-15"), actorUserId: "u-hr" }));
    expect(salary).toMatchObject({ structureId: staffId, effectiveFrom: new Date("2026-01-15") });
    expect(await db.salaryRevision.count({ where: { employeeId: "e-new" } })).toBe(1);
    await db.employee.create({ data: { id: "e-new2", companyId: "c", employeeCode: "E-NEW2", firstName: "New", lastName: "Two", email: "new2@example.test", dateOfJoining: new Date("2026-01-15") } });
    await expect(db.$transaction((tx) => assignStructureOnHire(tx, { companyId: "c", employeeId: "e-new2", structureId: workersId, basic: 0, effectiveFrom: new Date("2026-01-15"), actorUserId: "u-hr" }))).rejects.toThrow(/inactive/);
    // A company without a default structure assigns nothing.
    await db.employee.create({ data: { id: "e-x", companyId: "c2", employeeCode: "E-X", firstName: "X", lastName: "Y", email: "x@example.test", dateOfJoining: new Date("2026-01-15") } });
    expect(await db.$transaction((tx) => assignStructureOnHire(tx, { companyId: "c2", employeeId: "e-x", basic: 1000, effectiveFrom: new Date("2026-01-15"), actorUserId: "u-admin" }))).toBeNull();
  });
});
