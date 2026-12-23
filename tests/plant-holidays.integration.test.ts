import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listHolidays, POST as createHoliday, PATCH as updateHoliday, DELETE as deleteHoliday } from "../src/app/api/holidays/route";
import { GET as roster } from "../src/app/api/shifts/roster/route";
import { computePunchPair, getCompanySettings, holidayOn, isHoliday } from "../src/lib/attendance";

const json = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, ctx: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR_L1: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const EMP2: Who = { sub: "u-e2", role: "EMPLOYEE", employeeId: "e2" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };

// A Wednesday in a far-future year, so no weekly off is involved.
const PLANT_DAY = "2031-03-12";
const COMPANY_DAY = "2031-03-13";

describe("plant holidays (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let plantHolidayId = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-plant-holiday-test-"));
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
    await db.location.createMany({ data: [{ id: "L1", companyId: "c", name: "Plant 1" }, { id: "L2", companyId: "c", name: "Plant 2" }, { id: "L9", companyId: "c2", name: "Other plant" }] });
    await db.shiftType.create({ data: { id: "G", companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", breakMinutes: 60 } });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-e2", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr", locationId: "L1" } });
    const employee = (id: string, locationId: string | null, userId: string | null = null, companyId = "c") => ({ id, companyId, employeeCode: id, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), locationId, userId, defaultShiftId: companyId === "c" ? "G" : null });
    await db.employee.createMany({ data: [employee("e-hr", "L1", "u-hr"), employee("e1", "L1"), employee("e2", "L2", "u-e2"), employee("e0", null), employee("e9", "L9", null, "c2")] });
  }, 180_000);

  beforeEach(() => actAs(ADMIN));

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("creates plant holidays, refusing company-holiday dates, duplicates and other companies' plants", async () => {
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Founders day", date: COMPANY_DAY }))).status).toBe(201);
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Plant fair", date: COMPANY_DAY, locationId: "L1" }))).status).toBe(400);
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Plant fair", date: PLANT_DAY, locationId: "L9" }))).status).toBe(400);
    actAs(HR_L1);
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Plant fair", date: PLANT_DAY, locationId: "L2" }))).status).toBe(403);
    const made = await call(createHoliday, json("POST", "/api/holidays", { name: "Plant fair", date: PLANT_DAY, locationId: "L1" }));
    expect(made.status).toBe(201);
    plantHolidayId = (await made.json()).holiday.id;
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Again", date: PLANT_DAY, locationId: "L1" }))).status).toBe(400);
    actAs(EMP2);
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Mine", date: PLANT_DAY, locationId: "L2" }))).status).toBe(403);
    actAs(ADMIN);
    // Same date at another plant is fine.
    expect((await call(createHoliday, json("POST", "/api/holidays", { name: "Plant 2 fair", date: PLANT_DAY, locationId: "L2", isPaid: false }))).status).toBe(201);
  });

  it("lists company-wide and visible plant holidays", async () => {
    const list = async () => (await (await call(listHolidays, json("GET", "/api/holidays?year=2031"))).json()).holidays as { name: string; scope: string; location: { name: string } | null }[];
    expect((await list()).map((h) => `${h.scope}:${h.name}`)).toEqual(["PLANT:Plant fair", "PLANT:Plant 2 fair", "COMPANY:Founders day"]);
    actAs(HR_L1);
    expect((await list()).map((h) => h.name)).toEqual(["Plant fair", "Founders day"]);
    actAs(EMP2);
    expect((await list()).map((h) => h.name)).toEqual(["Plant 2 fair", "Founders day"]);
    actAs(OTHER);
    expect(await list()).toEqual([]);
  });

  it("applies a plant holiday only to that plant's employees", async () => {
    const day = new Date(`${PLANT_DAY}T00:00:00.000Z`);
    expect(await isHoliday("c", day)).toBe(false);
    expect(await isHoliday("c", day, "e1")).toBe(true);
    expect(await isHoliday("c", day, "e0")).toBe(false);
    expect((await holidayOn("c", day, "e2"))?.isPaid).toBe(false);
    expect(await isHoliday("c2", day, "e1")).toBe(false);
    expect((await holidayOn("c", new Date(`${COMPANY_DAY}T00:00:00.000Z`), "e0"))?.scope).toBe("COMPANY");

    const settings = await getCompanySettings("c");
    const shift = await db.shiftType.findUniqueOrThrow({ where: { id: "G" } });
    const punch = (employeeId: string) => computePunchPair({
      companyId: "c", employeeId, date: day, shift, settings, existingLateCountThisMonth: 0,
      checkInAt: new Date(`${PLANT_DAY}T03:30:00.000Z`), checkOutAt: new Date(`${PLANT_DAY}T12:30:00.000Z`),
    });
    const atPlant = await punch("e1");
    expect(atPlant.status).toBe("HOLIDAY");
    expect(atPlant.otType).toBe("HOLIDAY");
    const unassigned = await punch("e0");
    expect(unassigned.status).toBe("PRESENT");

    const grid = await (await call(roster, json("GET", `/api/shifts/roster?from=${PLANT_DAY}`))).json();
    const status = (id: string) => grid.rows.find((r: { employee: { id: string } }) => r.employee.id === id).days[0];
    expect(status("e1").status).toBe("HOLIDAY");
    expect(status("e1").holiday).toEqual({ name: "Plant fair", isPaid: true, scope: "PLANT" });
    expect(status("e0").status).toBe("SHIFT");
    expect(status("e2").holiday.name).toBe("Plant 2 fair");
    expect(grid.rows.find((r: { employee: { id: string } }) => r.employee.id === "e1").days[1].holiday.scope).toBe("COMPANY");
  });

  it("edits and deletes plant holidays within the session's plants", async () => {
    expect((await call(updateHoliday, json("PATCH", "/api/holidays", { id: plantHolidayId, name: "Moved", date: COMPANY_DAY }))).status).toBe(400);
    actAs(HR_L1);
    const plant2 = await db.plantHoliday.findFirstOrThrow({ where: { locationId: "L2" } });
    expect((await call(updateHoliday, json("PATCH", "/api/holidays", { id: plant2.id, name: "Mine", date: PLANT_DAY }))).status).toBe(404);
    expect((await call(updateHoliday, json("PATCH", "/api/holidays", { id: plantHolidayId, name: "Moved", date: PLANT_DAY, locationId: "L2" }))).status).toBe(404);
    const moved = await call(updateHoliday, json("PATCH", "/api/holidays", { id: plantHolidayId, name: "Plant fair (moved)", date: "2031-03-14", isPaid: false }));
    expect(moved.status).toBe(200);
    expect((await moved.json()).holiday).toMatchObject({ name: "Plant fair (moved)", isPaid: false, locationId: "L1" });
    expect((await call(deleteHoliday, json("DELETE", `/api/holidays?id=${plant2.id}`))).status).toBe(404);
    actAs(OTHER);
    expect((await call(deleteHoliday, json("DELETE", `/api/holidays?id=${plantHolidayId}`))).status).toBe(404);
    actAs(ADMIN);
    const company = await db.holiday.findFirstOrThrow({ where: { companyId: "c" } });
    expect((await call(updateHoliday, json("PATCH", "/api/holidays", { id: company.id, name: "x", date: COMPANY_DAY, locationId: "L1" }))).status).toBe(400);
    expect((await call(deleteHoliday, json("DELETE", `/api/holidays?id=${plantHolidayId}`))).status).toBe(200);
    expect(await db.plantHoliday.count({ where: { id: plantHolidayId } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: { startsWith: "PLANT_HOLIDAY_" } } })).toBe(4);
  });
});
