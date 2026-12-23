import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/** Org chart scoping against a real embedded PostgreSQL; auth mocked at the session boundary. */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as orgChart } from "../src/app/api/org-chart/route";

type Node = { id: string; name: string; lifecycle: string; designation: string | null; plant: { name: string } | null; children: Node[] };
type Dept = { id: string; name: string; head: { name: string } | null; headcount: number | null; children: Dept[] };
const ids = (nodes: Node[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children)]);
const as = (sub: string, role: string, employeeId?: string, companyId = "c") => { shared.sub = sub; shared.role = role; shared.employeeId = employeeId; shared.companyId = companyId; };
const chart = async (query = "") => {
  const response = await orgChart(new Request(`http://localhost/api/org-chart${query}`), undefined);
  return { status: response.status, body: response.status === 200 ? await response.json() as { people: Node[]; departments: Dept[]; scope: string; locations: { id: string }[] } : null };
};

describe("org chart", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-orgchart-test-"));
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
    await db.location.createMany({ data: [{ id: "p1", companyId: "c", name: "Plant 1" }, { id: "p2", companyId: "c", name: "Plant 2" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrp1", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrp1", locationId: "p1" } });
    await db.designation.createMany({ data: [{ id: "d-ceo", companyId: "c", title: "CEO", level: 9 }, { id: "d-mgr", companyId: "c", title: "Manager", level: 5 }, { id: "d-op", companyId: "c", title: "Operator", level: 1 }] });
    await db.department.create({ data: { id: "dep-ops", companyId: "c", name: "Operations", code: "OPS" } });
    await db.department.create({ data: { id: "dep-maint", companyId: "c", name: "Maintenance", code: "MNT", parentDepartmentId: "dep-ops", locationId: "p2" } });
    const employee = (id: string, managerId: string | null, extra: Record<string, unknown> = {}) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "X", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), managerId, ...extra });
    await db.employee.create({ data: employee("ceo", null, { designationId: "d-ceo", locationId: "p1", departmentId: "dep-ops" }) });
    await db.employee.create({ data: employee("mgr", "ceo", { userId: "u-mgr", designationId: "d-mgr", locationId: "p1", departmentId: "dep-ops" }) });
    await db.employee.create({ data: employee("mgr2", "ceo", { designationId: "d-mgr", locationId: "p2", departmentId: "dep-maint" }) });
    await db.employee.createMany({ data: [
      employee("emp", "mgr", { userId: "u-emp", designationId: "d-op", locationId: "p1" }),
      employee("emp2", "mgr", { designationId: "d-op", locationId: "p2" }),
      employee("deep", "emp2", { locationId: "p2" }),
      employee("x", "mgr2", { locationId: "p2" }),
      employee("gone", "mgr", { status: "EXITED", dateOfLeaving: new Date("2024-01-01") }),
      employee("hr", null, { userId: "u-hr" }),
    ] });
    await db.employee.create({ data: { id: "foreign", companyId: "c2", employeeCode: "F", firstName: "F", lastName: "X", email: "f@example.test", dateOfJoining: new Date("2020-01-01") } });
    await db.department.update({ where: { id: "dep-ops" }, data: { headEmployeeId: "ceo" } });
    await db.separation.create({ data: { companyId: "c", employeeId: "emp2", type: "RESIGNATION", stage: "NOTICE", reason: "x", requestedOn: new Date("2026-01-01"), createdById: "u-emp" } });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("gives ADMIN and HR the whole company tree of current staff, with designation, plant and lifecycle", async () => {
    as("u-admin", "ADMIN");
    const { body } = await chart();
    expect(body!.scope).toBe("COMPANY");
    expect(body!.people.map((n) => n.id).sort()).toEqual(["ceo", "hr"]);
    const ceo = body!.people.find((n) => n.id === "ceo")!;
    expect(ceo.children.map((n) => n.id)).toEqual(["mgr", "mgr2"]);
    expect(ids(body!.people).sort()).toEqual(["ceo", "deep", "emp", "emp2", "hr", "mgr", "mgr2", "x"]); // no exited, no other company
    const emp2 = ceo.children[0].children.find((n) => n.id === "emp2")!;
    expect(emp2).toMatchObject({ designation: "Operator", plant: { name: "Plant 2" }, lifecycle: "Notice" });
    expect(body!.departments).toHaveLength(1);
    expect(body!.departments[0]).toMatchObject({ name: "Operations", head: { name: "ceo X" }, headcount: 2 });
    expect(body!.departments[0].children[0]).toMatchObject({ name: "Maintenance", headcount: 1 });

    as("u-hr", "HR", "hr");
    expect(ids((await chart()).body!.people)).toHaveLength(8);
    expect(ids((await chart("?locationId=p2")).body!.people).sort()).toEqual(["deep", "emp2", "mgr2", "x"]);
  });

  it("narrows plant-limited HR to their plants", async () => {
    as("u-hrp1", "HR");
    const { body } = await chart();
    expect(ids(body!.people).sort()).toEqual(["ceo", "emp", "mgr"]);
    expect(body!.locations.map((l) => l.id)).toEqual(["p1"]);
    expect(body!.departments.map((d) => d.name)).toEqual(["Operations"]); // Maintenance is at plant 2
  });

  it("shows a manager their whole subtree and an employee their chain", async () => {
    as("u-mgr", "MANAGER", "mgr");
    let { body } = await chart();
    expect(body!.scope).toBe("TEAM");
    expect(body!.people.map((n) => n.id)).toEqual(["mgr"]);
    expect(ids(body!.people).sort()).toEqual(["deep", "emp", "emp2", "mgr"]);

    as("u-emp", "EMPLOYEE", "emp");
    ({ body } = await chart());
    expect(body!.scope).toBe("OWN");
    expect(body!.people.map((n) => n.id)).toEqual(["ceo"]);
    expect(ids(body!.people)).toEqual(["ceo", "mgr", "emp"]);
    expect(body!.departments[0].headcount).toBeNull();
    expect(body!.locations).toEqual([]);
  });

  it("keeps companies apart and respects a permission override", async () => {
    as("u2-admin", "ADMIN", undefined, "c2");
    expect(ids((await chart()).body!.people)).toEqual(["foreign"]);
    await shared.db.rolePermission.create({ data: { companyId: "c", role: "EMPLOYEE", permission: "employees.view", scope: "NONE" } });
    as("u-emp", "EMPLOYEE", "emp");
    expect((await chart()).status).toBe(403);
  });
});
