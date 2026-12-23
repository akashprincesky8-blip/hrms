import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Real migrations on a throwaway embedded PostgreSQL; never the developer's database.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listRotations, POST as createRotation, PATCH as updateRotation, DELETE as deleteRotation } from "../src/app/api/shifts/rotations/route";
import { GET as listAssignments, POST as assignRotation, PATCH as endAssignment, DELETE as removeAssignment } from "../src/app/api/shifts/rotations/assignments/route";
import { GET as preview } from "../src/app/api/shifts/rotations/preview/route";
import { GET as roster, POST as bulkAssign } from "../src/app/api/shifts/roster/route";
import { POST as shiftAction } from "../src/app/api/shifts/route";
import { isWeekOffFor, resolveDay, resolveShift } from "../src/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const json = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, ctx: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR_L1: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-e1", role: "EMPLOYEE", employeeId: "e1" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };

const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("shift rotations and roster (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  const base = addCalendarDays(today, 14);

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-rotation-test-"));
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
    await db.shiftType.createMany({ data: [
      { id: "A", companyId: "c", name: "Morning", code: "A", startTime: "06:00", endTime: "14:00" },
      { id: "B", companyId: "c", name: "Evening", code: "B", startTime: "14:00", endTime: "22:00" },
      { id: "P2", companyId: "c", name: "Plant 2 general", code: "P2", startTime: "09:00", endTime: "17:00", locationId: "L2" },
      { id: "X", companyId: "c2", name: "Other", code: "X", startTime: "09:00", endTime: "17:00" },
    ] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-e1", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr", locationId: "L1" } });
    const employee = (id: string, locationId: string | null, extra: Record<string, unknown> = {}, companyId = "c") => ({ id, companyId, employeeCode: id, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), locationId, ...extra });
    await db.employee.create({ data: employee("e-mgr", "L1", { userId: "u-mgr" }) });
    await db.employee.createMany({ data: [
      employee("e-hr", "L1", { userId: "u-hr" }),
      employee("e1", "L1", { userId: "u-e1", managerId: "e-mgr" }),
      employee("e2", "L1", { managerId: "e-mgr" }),
      employee("e3", "L2"),
      employee("e9", "L9", {}, "c2"),
    ] });
  }, 180_000);

  beforeEach(() => actAs(ADMIN));

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let rotationId = "";

  it("creates, validates and lists rotations", async () => {
    const good = { name: "AB-off", pattern: [{ shiftTypeId: "A", days: 2 }, { shiftTypeId: "B", days: 2 }, { shiftTypeId: null, days: 1 }] };
    actAs(EMP);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", good))).status).toBe(403);
    actAs(ADMIN);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", { name: "Off", pattern: [{ shiftTypeId: null, days: 7 }] }))).status).toBe(400);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", { name: "Foreign", pattern: [{ shiftTypeId: "X", days: 2 }] }))).status).toBe(400);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", { name: "Wrong plant", locationId: "L1", pattern: [{ shiftTypeId: "P2", days: 2 }] }))).status).toBe(400);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", { name: "Foreign plant", locationId: "L9", pattern: [{ shiftTypeId: "A", days: 2 }] }))).status).toBe(400);
    const made = await call(createRotation, json("POST", "/api/shifts/rotations", { ...good, locationId: "L1" }));
    expect(made.status).toBe(201);
    const { rotation } = await made.json();
    rotationId = rotation.id;
    expect(rotation.cycleDays).toBe(5);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", good))).status).toBe(409);
    expect((await call(createRotation, json("POST", "/api/shifts/rotations", { name: "Plant 2", locationId: "L2", pattern: [{ shiftTypeId: "P2", days: 5 }, { shiftTypeId: null, days: 2 }] }))).status).toBe(201);

    // HR limited to plant 1 does not see plant 2's rotation.
    actAs(HR_L1);
    const listed = await (await call(listRotations, json("GET", "/api/shifts/rotations"))).json();
    expect(listed.rotations.map((r: { name: string }) => r.name)).toEqual(["AB-off"]);
    // Another company sees and changes nothing.
    actAs(OTHER);
    expect((await (await call(listRotations, json("GET", "/api/shifts/rotations"))).json()).rotations).toEqual([]);
    expect((await call(updateRotation, json("PATCH", "/api/shifts/rotations", { id: rotationId, name: "Stolen" }))).status).toBe(404);
    expect((await call(deleteRotation, json("DELETE", `/api/shifts/rotations?id=${rotationId}`))).status).toBe(404);
  });

  it("assigns employees without overlaps, at the plant, outside locked payroll", async () => {
    const assign = (body: Record<string, unknown>) => call(assignRotation, json("POST", "/api/shifts/rotations/assignments", { rotationId, ...body }));
    expect((await assign({ employeeIds: ["e3"], startDate: iso(base) })).status).toBe(409); // plant 2 employee
    expect((await assign({ employeeIds: ["e9"], startDate: iso(base) })).status).toBe(404); // other company
    expect((await assign({ employeeIds: ["e1"], startDate: iso(base), offsetDays: 5 })).status).toBe(400);
    await db.payrollRun.create({ data: { companyId: "c", month: "2020-01", status: "COMPLETED" } });
    expect((await assign({ employeeIds: ["e1"], startDate: "2020-01-15" })).status).toBe(409);

    const ok = await assign({ employeeIds: ["e1", "e2"], startDate: iso(base), offsetDays: 0 });
    expect(ok.status).toBe(201);
    expect((await ok.json()).assignments).toHaveLength(2);
    // Overlap (even a later open-ended one) is refused, atomically.
    const again = await assign({ employeeIds: ["e-mgr", "e2"], startDate: iso(addCalendarDays(base, 30)) });
    expect(again.status).toBe(409);
    expect(await db.rotationAssignment.count({ where: { employeeId: "e-mgr" } })).toBe(0);

    actAs(MGR);
    const mine = await (await call(listAssignments, json("GET", "/api/shifts/rotations/assignments"))).json();
    expect(mine.assignments.map((a: { employeeId: string }) => a.employeeId).sort()).toEqual(["e1", "e2"]);
  });

  it("resolves the day: rotation pattern with its own week-off, roster overrides, plain company rule otherwise", async () => {
    const settingsWeekOff = 0;
    const days = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => resolveDay("c", "e1", addCalendarDays(base, i))));
    // The rotation's off day keeps a shift for timing (here the first shift by code).
    expect(days.map((d) => d.shift?.id)).toEqual(["A", "A", "B", "B", "A", "A"]);
    expect(days.map((d) => d.source)).toEqual(Array(6).fill("ROTATION"));
    expect(days.map((d) => d.weekOff)).toEqual([false, false, false, false, true, false]);
    // A rotation working day on Sunday is not a week-off; the rotation's off day is.
    for (let i = 0; i < 5; i++) {
      expect(await isWeekOffFor("c", "e1", addCalendarDays(base, i), settingsWeekOff)).toBe(i === 4);
    }
    // e-mgr has no rotation: company Sunday rule, first shift by code.
    const sunday = addCalendarDays(base, (7 - base.getUTCDay()) % 7);
    expect(await isWeekOffFor("c", "e-mgr", sunday, settingsWeekOff)).toBe(true);
    expect((await resolveShift("c", "e-mgr", sunday))?.id).toBe("A");

    // An older open-ended roster row is replaced by the rotation; a dated range overrides it.
    await db.shiftAssignment.create({ data: { employeeId: "e1", shiftTypeId: "B", startDate: today } });
    expect((await resolveDay("c", "e1", base)).source).toBe("ROTATION");
    const bulk = await call(bulkAssign, json("POST", "/api/shifts/roster", { employeeIds: ["e1"], shiftTypeId: "B", startDate: iso(base), endDate: iso(base) }));
    expect(bulk.status).toBe(201);
    const overridden = await resolveDay("c", "e1", base);
    expect([overridden.source, overridden.shift?.id, overridden.weekOff]).toEqual(["ROSTER", "B", false]);
    expect((await resolveDay("c", "e1", addCalendarDays(base, 1))).source).toBe("ROTATION");
    // Before the rotation the standing roster row applies.
    expect((await resolveShift("c", "e1", addCalendarDays(base, -1)))?.id).toBe("B");
  });

  it("previews an employee's days and a rotation pattern", async () => {
    actAs(EMP);
    const own = await (await call(preview, json("GET", `/api/shifts/rotations/preview?from=${iso(addCalendarDays(base, 1))}&days=5`))).json();
    expect(own.days.map((d: { status: string; shift: { id: string } | null }) => d.status === "WEEK_OFF" ? "off" : d.shift?.id)).toEqual(["A", "B", "B", "off", "A"]);
    expect((await call(preview, json("GET", `/api/shifts/rotations/preview?employeeId=e2`))).status).toBe(404);
    expect((await call(preview, json("GET", `/api/shifts/rotations/preview?rotationId=${rotationId}`))).status).toBe(403);
    actAs(ADMIN);
    const pattern = await (await call(preview, json("GET", `/api/shifts/rotations/preview?rotationId=${rotationId}&startDate=${iso(base)}&offsetDays=2&days=4`))).json();
    expect(pattern.days.map((d: { shiftTypeId: string | null }) => d.shiftTypeId)).toEqual(["B", "B", null, "A"]);
    actAs(OTHER);
    expect((await call(preview, json("GET", `/api/shifts/rotations/preview?employeeId=e1`))).status).toBe(404);
  });

  it("shows a roster grid scoped by plant, team and company", async () => {
    const grid = async (query: string) => (await call(roster, json("GET", `/api/shifts/roster?${query}`))).json();
    const week = await grid(`from=${iso(base)}`);
    expect(week.dates).toHaveLength(7);
    const ids = week.rows.map((r: { employee: { id: string } }) => r.employee.id).sort();
    expect(ids).toEqual(["e-hr", "e-mgr", "e1", "e2", "e3"]);
    const e1 = week.rows.find((r: { employee: { id: string } }) => r.employee.id === "e1");
    expect(e1.days.map((d: { status: string; shift: { id: string } | null }) => d.status === "SHIFT" ? d.shift?.id : d.status)).toEqual(["B", "A", "B", "B", "WEEK_OFF", "A", "A"]);
    expect(e1.days[0].source).toBe("ROSTER");
    expect((await grid(`from=${iso(base)}&locationId=L2`)).rows.map((r: { employee: { id: string } }) => r.employee.id)).toEqual(["e3"]);
    const month = await grid(`from=${iso(base)}&view=month`);
    expect(month.dates.length).toBeGreaterThanOrEqual(28);
    expect(month.dates[0].endsWith("-01")).toBe(true);
    actAs(HR_L1);
    expect((await grid(`from=${iso(base)}`)).rows.map((r: { employee: { id: string } }) => r.employee.id).sort()).toEqual(["e-hr", "e-mgr", "e1", "e2"]);
    actAs(MGR);
    expect((await grid(`from=${iso(base)}`)).rows.map((r: { employee: { id: string } }) => r.employee.id).sort()).toEqual(["e-mgr", "e1", "e2"]);
    actAs(EMP);
    expect((await grid(`from=${iso(base)}`)).rows.map((r: { employee: { id: string } }) => r.employee.id)).toEqual(["e1"]);
    actAs(OTHER);
    expect((await grid(`from=${iso(base)}`)).rows.map((r: { employee: { id: string } }) => r.employee.id)).toEqual(["e9"]);
  });

  it("bulk assigns atomically with the single-assignment rules", async () => {
    const bulk = (body: Record<string, unknown>) => call(bulkAssign, json("POST", "/api/shifts/roster", body));
    const from = addCalendarDays(base, 20);
    const to = addCalendarDays(base, 26);
    expect((await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "A", startDate: iso(addCalendarDays(today, -1)), endDate: iso(to) })).status).toBe(409);
    expect((await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "P2", startDate: iso(from), endDate: iso(to) })).status).toBe(409); // plant 2 shift for a plant 1 employee
    expect((await bulk({ employeeIds: ["e2", "e9"], shiftTypeId: "A", startDate: iso(from), endDate: iso(to) })).status).toBe(404);
    expect((await bulk({ employeeIds: ["e2"], shiftTypeId: "X", startDate: iso(from), endDate: iso(to) })).status).toBe(404);
    expect((await bulk({ employeeIds: ["e2"], shiftTypeId: "A", startDate: iso(to), endDate: iso(from) })).status).toBe(400);
    actAs(MGR);
    expect((await bulk({ employeeIds: ["e2"], shiftTypeId: "A", startDate: iso(from), endDate: iso(to) })).status).toBe(403);
    actAs(HR_L1);
    expect((await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "A", startDate: iso(from), endDate: iso(to) })).status).toBe(404); // e3 is outside HR's plant

    // An open-ended row starting inside the range conflicts; nothing is written.
    await db.shiftAssignment.create({ data: { id: "open-e3", employeeId: "e3", shiftTypeId: "P2", startDate: addCalendarDays(from, 2) } });
    actAs(ADMIN);
    const before = await db.shiftAssignment.count();
    expect((await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "A", startDate: iso(from), endDate: iso(to) })).status).toBe(409);
    expect(await db.shiftAssignment.count()).toBe(before);
    await db.shiftAssignment.delete({ where: { id: "open-e3" } });

    const made = await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "A", startDate: iso(from), endDate: iso(to) });
    expect(made.status).toBe(201);
    expect((await made.json()).assignments).toHaveLength(2);
    // Repeating the bulk for the same range replaces the rows it made.
    const again = await bulk({ employeeIds: ["e2", "e3"], shiftTypeId: "B", startDate: iso(from), endDate: iso(to) });
    expect((await again.json()).replaced).toBe(2);
    expect((await resolveShift("c", "e3", addCalendarDays(from, 3)))?.id).toBe("B");
    expect(await db.auditLog.count({ where: { action: "SHIFT_BULK_ASSIGNED" } })).toBe(3);
  });

  it("ends, removes and protects rotations and their shifts", async () => {
    const row = await db.rotationAssignment.findFirstOrThrow({ where: { employeeId: "e2" } });
    expect((await call(shiftAction, json("POST", "/api/shifts", { action: "delete", id: "B" }))).status).toBe(409);
    await db.shiftType.create({ data: { id: "C", companyId: "c", name: "Night", code: "C", startTime: "22:00", endTime: "06:00" } });
    await db.shiftRotation.create({ data: { companyId: "c", name: "Uses C", patternJson: [{ shiftTypeId: "C", days: 1 }], cycleDays: 1 } });
    const refused = await call(shiftAction, json("POST", "/api/shifts", { action: "delete", id: "C" }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/rotation/);

    expect((await call(deleteRotation, json("DELETE", `/api/shifts/rotations?id=${rotationId}`))).status).toBe(409);
    expect((await call(endAssignment, json("PATCH", "/api/shifts/rotations/assignments", { id: row.id, endDate: "2020-01-20" }))).status).toBe(400);
    const ended = await call(endAssignment, json("PATCH", "/api/shifts/rotations/assignments", { id: row.id, endDate: iso(addCalendarDays(base, 2)) }));
    expect(ended.status).toBe(200);
    expect((await resolveDay("c", "e2", addCalendarDays(base, 3))).source).not.toBe("ROTATION");
    // A later assignment now fits; deleting a future one works, a started one must be ended.
    const later = await call(assignRotation, json("POST", "/api/shifts/rotations/assignments", { rotationId, employeeIds: ["e2"], startDate: iso(addCalendarDays(base, 40)) }));
    expect(later.status).toBe(201);
    const laterId = (await later.json()).assignments[0].id;
    expect((await call(endAssignment, json("PATCH", "/api/shifts/rotations/assignments", { id: row.id, endDate: null }))).status).toBe(409);
    expect((await call(removeAssignment, json("DELETE", `/api/shifts/rotations/assignments?id=${laterId}`))).status).toBe(200);
    const started = await db.rotationAssignment.create({ data: { rotationId, employeeId: "e-mgr", startDate: addCalendarDays(today, -3), endDate: addCalendarDays(today, -1) } });
    expect((await call(removeAssignment, json("DELETE", `/api/shifts/rotations/assignments?id=${started.id}`))).status).toBe(409);

    // A pattern followed in a processed payroll month cannot change.
    const old = await db.rotationAssignment.create({ data: { rotationId, employeeId: "e-hr", startDate: new Date("2020-01-01"), endDate: new Date("2020-01-31") } });
    expect((await call(updateRotation, json("PATCH", "/api/shifts/rotations", { id: rotationId, pattern: [{ shiftTypeId: "A", days: 3 }, { shiftTypeId: null, days: 1 }] }))).status).toBe(409);
    expect((await call(updateRotation, json("PATCH", "/api/shifts/rotations", { id: rotationId, isActive: false }))).status).toBe(200);
    expect((await call(assignRotation, json("POST", "/api/shifts/rotations/assignments", { rotationId, employeeIds: ["e-hr"], startDate: iso(addCalendarDays(base, 60)) }))).status).toBe(409);
    await db.rotationAssignment.delete({ where: { id: old.id } });
  });
});
