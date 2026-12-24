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
 * Employee skill category (the minimum-wage master field) through the
 * employee create, read and edit routes, against a real embedded Postgres.
 * Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "admin-user", employeeId: "admin-emp" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "admin@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Tester", tokenVersion: 0 }),
  getPunchSession: async () => ({ sub: shared.sub, loginMethod: "password" }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listEmployees, POST as createEmployee } from "../src/app/api/employees/route";
import { GET as getEmployee, PATCH as updateEmployee } from "../src/app/api/employees/[id]/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const create = (data: Record<string, unknown>) => createEmployee(send("POST", "/api/employees", { lastName: "Test", dateOfJoining: "2020-01-01", createLogin: false, ...data }), undefined);
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const update = (id: string, data: Record<string, unknown>) => updateEmployee(send("PATCH", `/api/employees/${id}`, data), ctx(id));
const read = async (id: string) => (await (await getEmployee(send("GET", `/api/employees/${id}`), ctx(id))).json()).employee as { skillCategory: string | null };

describe("employee skill category", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-skill-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "User" (id,"companyId",email,"passwordHash",role,"updatedAt") VALUES ('admin-user','c','admin@example.test','x','ADMIN',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt","userId") VALUES ('admin-emp','c','ADM','Ad','Min','admin@example.test','2019-01-01',now(),'admin-user');`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 120_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("saves a skill category on create and shows it in the list, the profile and the audit", async () => {
    const res = await create({ firstName: "Sam", email: "sam@example.test", employeeCode: "S1", skillCategory: "SEMI_SKILLED" });
    expect(res.status).toBe(201);
    const { employee } = await res.json();
    expect(employee.skillCategory).toBe("SEMI_SKILLED");
    expect((await read(employee.id)).skillCategory).toBe("SEMI_SKILLED");
    const list = await (await listEmployees(send("GET", "/api/employees?q=S1"), undefined)).json();
    expect(list.employees.find((e: { id: string }) => e.id === employee.id).skillCategory).toBe("SEMI_SKILLED");
    const audit = await shared.db.auditLog.findFirst({ where: { action: "EMPLOYEE_CREATED", entityId: employee.id } });
    expect((audit?.metaJson as { skillCategory?: string }).skillCategory).toBe("SEMI_SKILLED");
  });

  it("creates an employee without a skill category (it stays null)", async () => {
    const res = await create({ firstName: "Nil", email: "nil@example.test", employeeCode: "S2" });
    expect(res.status).toBe(201);
    const { employee } = await res.json();
    expect(employee.skillCategory).toBeNull();
    const nulled = await create({ firstName: "Nul", email: "nul@example.test", employeeCode: "S3", skillCategory: null });
    expect(nulled.status).toBe(201);
    expect((await nulled.json()).employee.skillCategory).toBeNull();
  });

  it("rejects an unknown skill category with 400 on create and on edit", async () => {
    const bad = await create({ firstName: "Bad", email: "bad@example.test", employeeCode: "S4", skillCategory: "EXPERT" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/Skill category/);
    expect(await shared.db.employee.count({ where: { employeeCode: "S4" } })).toBe(0);
    const blank = await create({ firstName: "Blank", email: "blank@example.test", employeeCode: "S5", skillCategory: "" });
    expect(blank.status).toBe(400);

    const { employee } = await (await create({ firstName: "Edit", email: "edit@example.test", employeeCode: "S6", skillCategory: "SKILLED" })).json();
    const res = await update(employee.id, { skillCategory: "skilled" });
    expect(res.status).toBe(400);
    expect((await read(employee.id)).skillCategory).toBe("SKILLED");
  });

  it("changes and clears the skill category on edit, with before/after in the audit", async () => {
    const { employee } = await (await create({ firstName: "Chg", email: "chg@example.test", employeeCode: "S7", skillCategory: "UNSKILLED" })).json();

    const changed = await update(employee.id, { skillCategory: "HIGHLY_SKILLED" });
    expect(changed.status).toBe(200);
    expect((await changed.json()).employee.skillCategory).toBe("HIGHLY_SKILLED");
    expect((await read(employee.id)).skillCategory).toBe("HIGHLY_SKILLED");

    const cleared = await update(employee.id, { skillCategory: null });
    expect(cleared.status).toBe(200);
    expect((await read(employee.id)).skillCategory).toBeNull();

    // Leaving the field out of an edit keeps it.
    await update(employee.id, { skillCategory: "CLERICAL" });
    expect((await update(employee.id, { phone: "12345" })).status).toBe(200);
    expect((await read(employee.id)).skillCategory).toBe("CLERICAL");

    const audits = await shared.db.auditLog.findMany({ where: { action: "EMPLOYEE_UPDATED", entityId: employee.id }, orderBy: { createdAt: "asc" } });
    const changes = audits.map((a) => (a.metaJson as { changes: Record<string, unknown> }).changes.skillCategory);
    expect(changes.slice(0, 3)).toEqual([
      { before: "UNSKILLED", after: "HIGHLY_SKILLED" },
      { before: "HIGHLY_SKILLED", after: null },
      { before: null, after: "CLERICAL" },
    ]);
    expect(changes[3]).toBeUndefined();
  });

  it("the database refuses an unknown value written around the API", async () => {
    await expect(client.query(`UPDATE "Employee" SET "skillCategory"='EXPERT' WHERE id='admin-emp'`)).rejects.toThrow(/skillCategory/);
  });
});
