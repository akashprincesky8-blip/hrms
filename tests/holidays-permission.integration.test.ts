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
 * Holiday calendar writes go through the org.manage permission (ADMIN/HR by
 * default): a role granted it may add, change and delete holidays and sees
 * every plant's holidays; a role it is taken from may not.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { DELETE, GET, PATCH, POST } from "../src/app/api/holidays/route";

type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("holidays and org.manage", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-holiday-perm-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.location.createMany({ data: [{ id: "p1", companyId: "c", name: "Plant 1" }, { id: "p2", companyId: "c", name: "Plant 2" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE")] });
    const person = (id: string, userId: string, locationId: string) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, locationId });
    await db.employee.createMany({ data: [person("e-mgr", "u-mgr", "p1"), person("e-emp", "u-emp", "p1")] });
    await db.plantHoliday.create({ data: { companyId: "c", locationId: "p2", name: "Plant two day", date: new Date("2031-05-05") } });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  const create = async (who: Who, date: string) => { actAs(who); return POST(req("POST", "/api/holidays", { name: "Festival", date }), undefined); };

  it("keeps the default: ADMIN and HR manage holidays, managers and employees cannot", async () => {
    expect((await create(ADMIN, "2031-01-06")).status).toBe(201);
    expect((await create(HR, "2031-01-07")).status).toBe(201);
    expect((await create(MGR, "2031-01-08")).status).toBe(403);
    expect((await create(EMP, "2031-01-09")).status).toBe(403);
    // A manager sees only their own plant's holidays by default.
    actAs(MGR);
    const list = await (await GET(req("GET", "/api/holidays?year=2031"), undefined)).json() as { holidays: { name: string }[] };
    expect(list.holidays.map((h) => h.name)).not.toContain("Plant two day");
  });

  it("follows a company override of org.manage", async () => {
    await db.rolePermission.createMany({ data: [
      { companyId: "c", role: "MANAGER", permission: "org.manage", scope: "COMPANY" },
      { companyId: "c", role: "HR", permission: "org.manage", scope: "NONE" },
    ] });
    const made = await create(MGR, "2031-01-08");
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { holiday: { id: string } }).holiday.id;
    actAs(MGR);
    expect((await PATCH(req("PATCH", "/api/holidays", { id, name: "Renamed", date: "2031-01-10" }), undefined)).status).toBe(200);
    const list = await (await GET(req("GET", "/api/holidays?year=2031"), undefined)).json() as { holidays: { name: string }[] };
    expect(list.holidays.map((h) => h.name)).toContain("Plant two day");

    expect((await create(HR, "2031-01-11")).status).toBe(403);
    actAs(HR);
    expect((await DELETE(req("DELETE", `/api/holidays?id=${id}`), undefined)).status).toBe(403);
    actAs(MGR);
    expect((await DELETE(req("DELETE", `/api/holidays?id=${id}`), undefined)).status).toBe(200);
  });
});
