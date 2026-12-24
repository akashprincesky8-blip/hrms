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
 * Safety incident register against a real embedded PostgreSQL (real
 * migrations): reporting and numbering, view scopes (own, team, plant),
 * the investigate / close / reopen / authority-report steps, summary
 * figures and isolation between companies.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listIncidents, POST as reportIncident } from "../src/app/api/safety/incidents/route";
import { GET as getIncident, PATCH as patchIncident } from "../src/app/api/safety/incidents/[id]/route";
import { GET as getSummary } from "../src/app/api/safety/incidents/summary/route";
import { GET as getPeople } from "../src/app/api/safety/people/route";
import { dateOnlyInTimeZone } from "../src/lib/utils";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR1: Who = { sub: "u-hr1", role: "HR", employeeId: "e-hr1" }; // limited to plant L1
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" }; // reports to e-mgr, plant L1
const EMP2: Who = { sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" }; // no manager, plant L2
const EMP3: Who = { sub: "u-emp3", role: "EMPLOYEE", employeeId: "e-emp3" }; // reports to e-mgr, plant L2
const OWNER: Who = { sub: "u-own", role: "EMPLOYEE", employeeId: "e-own" }; // plant L1, no relation to anyone
const ADMIN2: Who = { sub: "u2-admin", role: "ADMIN", employeeId: "e2-admin", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function json(res: Response) { return { status: res.status, body: await res.json() }; }
const report = async (body: Record<string, unknown>) => json(await reportIncident(send("POST", "/api/safety/incidents", { type: "NEAR_MISS", description: "Oil on the floor", ...body }), undefined));
const list = async (query = "") => json(await listIncidents(send("GET", `/api/safety/incidents${query}`), undefined));
const detail = async (id: string) => json(await getIncident(send("GET", `/api/safety/incidents/${id}`), ctx(id)));
const act = async (id: string, body: Record<string, unknown>) => json(await patchIncident(send("PATCH", `/api/safety/incidents/${id}`, body), ctx(id)));
const summary = async (query = "") => json(await getSummary(send("GET", `/api/safety/incidents/summary${query}`), undefined));
const people = async (query: string) => json(await getPeople(send("GET", `/api/safety/people${query}`), undefined));
const ids = (body: { incidents: { id: string }[] }) => body.incidents.map((i) => i.id).sort();

describe("safety incidents", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let year: number;
  const created: Record<string, string> = {};

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-safety-test-"));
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
    year = dateOnlyInTimeZone(new Date(), "Asia/Kolkata").getUTCFullYear();

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [
      { id: "L1", companyId: "c", name: "Plant One", state: "MH" },
      { id: "L2", companyId: "c", name: "Plant Two", state: "KA" },
      { id: "L9", companyId: "c2", name: "Other Plant", state: "MH" },
    ] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [
      user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hr1", "HR"), user("u-mgr", "MANAGER"),
      user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u-emp3", "EMPLOYEE"), user("u-own", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2"),
    ] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "L1" } });
    const employee = (id: string, userId: string | null, locationId: string | null, extra: Record<string, unknown> = {}) => ({
      id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId, ...extra,
    });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin", "L1"), employee("e-hr", "u-hr", "L1"), employee("e-hr1", "u-hr1", "L1"), employee("e-mgr", "u-mgr", "L1"),
      employee("e-own", "u-own", "L1"), employee("e2-admin", "u2-admin", "L9", { companyId: "c2" }),
    ] });
    await db.employee.createMany({ data: [
      employee("e-emp", "u-emp", "L1", { managerId: "e-mgr" }), employee("e-emp2", "u-emp2", "L2"), employee("e-emp3", "u-emp3", "L2", { managerId: "e-mgr" }),
    ] });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("an employee reports: numbered, reporter is themself, plant defaults to theirs, the safety team is told", async () => {
    as(EMP);
    const res = await report({ severity: "MEDIUM", area: "Press shop", occurredAt: new Date(Date.now() - 3600_000).toISOString() });
    expect(res.status).toBe(201);
    expect(res.body.incident).toMatchObject({ incidentNo: `INC/${year}/0001`, status: "OPEN" });
    created.emp = res.body.incident.id;
    const row = await db.safetyIncident.findUniqueOrThrow({ where: { id: created.emp } });
    expect([row.companyId, row.employeeId, row.createdById, row.locationId, row.area]).toEqual(["c", "e-emp", "u-emp", "L1", "Press shop"]);
    const audit = await db.auditLog.findMany({ where: { entity: "SafetyIncident", entityId: created.emp } });
    expect(audit.map((a) => a.action)).toEqual(["SAFETY_INCIDENT_REPORTED"]);
    const told = (await db.notification.findMany({ where: { title: { contains: `INC/${year}/0001` } } })).map((n) => n.userId).sort();
    // ADMIN, HR, the L1 HR and the reporter's own manager; not the reporter, not other employees.
    expect(told).toEqual(["u-admin", "u-hr", "u-hr1", "u-mgr"]);
  });

  it("numbers stay unique under concurrent reports, and per company", async () => {
    as(EMP3);
    const results = await Promise.all([1, 2, 3, 4].map(() => report({ type: "HAZARD", description: "Loose cable" })));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const numbers = results.map((r) => r.body.incident.incidentNo).sort();
    expect(numbers).toEqual([2, 3, 4, 5].map((n) => `INC/${year}/000${n}`));
    created.emp3 = results[0].body.incident.id;
    const row = await db.safetyIncident.findUniqueOrThrow({ where: { id: created.emp3 } });
    expect(row.locationId).toBe("L2");

    as(ADMIN2);
    const other = await report({ description: "Other company" });
    expect(other.body.incident.incidentNo).toBe(`INC/${year}/0001`);
    created.c2 = other.body.incident.id;
  });

  it("an employee may name only themself as the injured person and only pick their plants", async () => {
    as(EMP2);
    expect((await report({ type: "INJURY", injuredEmployeeId: "e-emp", description: "Cut hand" })).status).toBe(404);
    expect((await report({ type: "INJURY", description: "x", locationId: "L9" })).status).toBe(404);
    expect((await report({ type: "NEAR_MISS", description: "x", lostDays: 3 })).status).toBe(400);
    expect((await report({ type: "NEAR_MISS", description: "x", occurredAt: new Date(Date.now() + 86400_000).toISOString() })).status).toBe(400);
    const res = await report({ type: "INJURY", severity: "HIGH", injuredEmployeeId: "e-emp2", injuryNature: "Cut", bodyPart: "Hand", lostDays: 2, description: "Cut hand on blade" });
    expect(res.status).toBe(201);
    created.emp2 = res.body.incident.id;
    const picker = await people("?purpose=injured");
    expect(picker.body.employees.map((e: { id: string }) => e.id)).toEqual(["e-emp2"]);
    expect((await people("?purpose=owner")).status).toBe(403);
  });

  it("view scopes: employee sees own, manager their team, plant-limited HR their plants, HR everything", async () => {
    as(EMP);
    const mine = await list();
    expect(mine.status).toBe(200);
    expect(ids(mine.body)).toEqual([created.emp]);
    expect(mine.body.viewer).toMatchObject({ canReport: true, canManage: false, viewScope: "OWN" });
    expect((await detail(created.emp2)).status).toBe(404);

    as(MGR);
    const team = await list("?pageSize=100");
    // e-emp's incident and the four from e-emp3; never e-emp2's.
    expect(team.body.pagination.total).toBe(5);
    expect(ids(team.body)).toContain(created.emp);
    expect(ids(team.body)).not.toContain(created.emp2);
    expect((await detail(created.emp2)).status).toBe(404);

    as(HR1);
    const plant = await list("?pageSize=100");
    expect(ids(plant.body)).toEqual([created.emp]);
    expect(plant.body.plants.map((p: { id: string }) => p.id)).toEqual(["L1"]);
    expect((await detail(created.emp3)).status).toBe(404);
    expect((await act(created.emp3, { action: "investigate" })).status).toBe(404);

    as(HR);
    const all = await list("?pageSize=100");
    expect(all.body.pagination.total).toBe(6);
    const filtered = await list("?severity=HIGH&type=INJURY&locationId=L2");
    expect(ids(filtered.body)).toEqual([created.emp2]);
    expect((await list("?status=CLOSED")).body.incidents).toEqual([]);
    expect((await list("?status=DONE")).status).toBe(400);
    const paged = await list("?pageSize=2&page=2");
    expect([paged.body.incidents.length, paged.body.pagination.totalPages]).toEqual([2, 3]);
  });

  it("only managers of the incident's plant can act on it", async () => {
    as(MGR);
    const res = await act(created.emp, { action: "investigate", rootCause: "Leak" });
    expect(res.status).toBe(403);
    as(EMP);
    expect((await act(created.emp, { action: "close", rootCause: "a", correctiveAction: "b" })).status).toBe(403);
  });

  it("investigate, close, reopen and record the authority report; every step audited, the owner told", async () => {
    as(HR1);
    const due = dateOnlyInTimeZone(new Date(Date.now() + 7 * 86400_000), "Asia/Kolkata").toISOString().slice(0, 10);
    // The owner must be inside the manager's plants.
    expect((await act(created.emp, { action: "investigate", actionOwnerId: "e-emp3" })).status).toBe(404);
    const inv = await act(created.emp, { action: "investigate", rootCause: "Leaking hydraulic hose", actionOwnerId: "e-own", actionDueOn: due });
    expect(inv.status).toBe(200);
    expect(inv.body.incident).toMatchObject({ status: "INVESTIGATING", rootCause: "Leaking hydraulic hose", actionDueOn: due, actionOwner: { id: "e-own" } });
    expect(inv.body.incident.actions).toEqual(["investigate", "update", "close"]);
    const ownerNote = await db.notification.findFirst({ where: { userId: "u-own", title: { contains: "Safety action assigned" } } });
    expect(ownerNote).toMatchObject({ type: "TASK", link: `/safety?id=${created.emp}` });

    // The action owner can now open it.
    as(OWNER);
    expect((await detail(created.emp)).status).toBe(200);

    as(HR1);
    const noFix = await act(created.emp, { action: "close" });
    expect([noFix.status, noFix.body.error]).toEqual([400, "Record the corrective action before closing"]);
    const closed = await act(created.emp, { action: "close", correctiveAction: "Hose replaced; weekly check added" });
    expect(closed.status).toBe(200);
    expect(closed.body.incident.status).toBe("CLOSED");
    const row = await db.safetyIncident.findUniqueOrThrow({ where: { id: created.emp } });
    expect([row.closedById, !!row.closedAt]).toEqual(["u-hr1", true]);
    expect((await act(created.emp, { action: "update", area: "Elsewhere" })).status).toBe(409);
    expect((await act(created.emp, { action: "close", rootCause: "a", correctiveAction: "b" })).status).toBe(409);
    const reporterNote = await db.notification.findFirst({ where: { userId: "u-emp", title: { contains: "closed" } } });
    expect(reporterNote).not.toBeNull();

    expect((await act(created.emp, { action: "mark-reported", authorityReportedOn: due, authorityRef: "X" })).status).toBe(409);
    const reopened = await act(created.emp, { action: "reopen", reason: "Second leak found" });
    expect(reopened.status).toBe(200);
    expect(reopened.body.incident.status).toBe("INVESTIGATING");
    expect((await db.safetyIncident.findUniqueOrThrow({ where: { id: created.emp } })).closedAt).toBeNull();
    expect((await act(created.emp, { action: "reopen", reason: "again" })).status).toBe(409);

    const upd = await act(created.emp, { action: "update", reportable: true, severity: "HIGH" });
    expect(upd.body.incident).toMatchObject({ reportable: true, reportPending: true, severity: "HIGH" });
    // Moving it to a plant the manager does not cover is refused.
    expect((await act(created.emp, { action: "update", locationId: "L2" })).status).toBe(404);
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata").toISOString().slice(0, 10);
    const rep = await act(created.emp, { action: "mark-reported", authorityReportedOn: today, authorityRef: "DISH/2026/77" });
    expect(rep.status).toBe(200);
    expect(rep.body.incident).toMatchObject({ authorityReportedOn: today, authorityRef: "DISH/2026/77", reportPending: false });

    const audit = await db.auditLog.findMany({ where: { entity: "SafetyIncident", entityId: created.emp }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => a.action)).toEqual([
      "SAFETY_INCIDENT_REPORTED", "SAFETY_INCIDENT_INVESTIGATE", "SAFETY_INCIDENT_CLOSE", "SAFETY_INCIDENT_REOPEN", "SAFETY_INCIDENT_UPDATE", "SAFETY_INCIDENT_AUTHORITY_REPORTED",
    ]);
    expect(audit[3].metaJson).toMatchObject({ from: "CLOSED", to: "INVESTIGATING", reason: "Second leak found" });
    expect(rep.body.history.map((h: { action: string }) => h.action)).toEqual(audit.map((a) => a.action));
  });

  it("people outside the viewer's scope are hidden, with their injury details", async () => {
    as(HR);
    // e-emp2 (not in the manager's team) recorded as injured on e-emp3's report.
    const upd = await act(created.emp3, { action: "update", type: "INJURY", injuredEmployeeId: "e-emp2", injuryNature: "Bruise", bodyPart: "Arm", lostDays: 1 });
    expect(upd.status).toBe(200);
    expect(upd.body.incident.injured).toMatchObject({ id: "e-emp2" });
    as(MGR);
    const seen = await detail(created.emp3);
    expect(seen.status).toBe(200);
    expect(seen.body.incident).toMatchObject({ injured: { hidden: true }, injuryNature: null, bodyPart: null, reporter: { id: "e-emp3" } });
    expect(seen.body.history).toEqual([]);
  });

  it("summary counts the period and gives LTIFR only with man-hours", async () => {
    as(HR);
    const s = await summary();
    expect(s.status).toBe(200);
    expect(s.body.summary).toMatchObject({ total: 6, lostTimeInjuries: 2, lostDays: 3, ltifr: null, manHours: null, reportablePending: 0, openOverdueActions: 0 });
    expect(s.body.summary.byType).toEqual({ NEAR_MISS: 1, INJURY: 2, PROPERTY_DAMAGE: 0, HAZARD: 3 });
    const withHours = await summary("?manHours=200000");
    expect(withHours.body.summary.ltifr).toBe(10);
    expect((await summary("?manHours=-1")).status).toBe(400);
    expect((await summary("?locationId=L1")).body.summary.total).toBe(1);

    // An overdue action on an open incident.
    await db.safetyIncident.update({ where: { id: created.emp2 }, data: { status: "INVESTIGATING", actionDueOn: new Date("2020-01-01") } });
    expect((await summary()).body.summary.openOverdueActions).toBe(1);
    as(EMP);
    const own = await summary();
    expect(own.body.summary).toMatchObject({ total: 1, openOverdueActions: 0 });
  });

  it("companies never see each other's incidents", async () => {
    as(ADMIN2);
    const mine = await list();
    expect(ids(mine.body)).toEqual([created.c2]);
    expect((await detail(created.emp)).status).toBe(404);
    expect((await act(created.emp, { action: "investigate" })).status).toBe(404);
    expect((await report({ locationId: "L1" })).status).toBe(404);
    as(ADMIN);
    expect((await detail(created.c2)).status).toBe(404);
    expect((await act(created.emp, { action: "investigate", actionOwnerId: "e2-admin" })).status).toBe(404);
    expect((await summary()).body.summary.total).toBe(6);
  });
});
