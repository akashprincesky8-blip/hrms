import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Visitor and vehicle passes against the real migrations on a throwaway
// embedded PostgreSQL: approval flows, the security desk per plant, check-in
// rules, expiry, pass numbering and the privacy of ID and phone numbers.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0, loginMethod: "password" });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { GET as capabilities } from "../src/app/api/gate/route";
import { GET as hosts } from "../src/app/api/gate/hosts/route";
import { GET as listVisitors, POST as createVisitor } from "../src/app/api/gate/visitors/route";
import { GET as visitorDetail, POST as visitorAction } from "../src/app/api/gate/visitors/[id]/route";
import { GET as listVehicles, POST as createVehicle } from "../src/app/api/gate/vehicles/route";
import { GET as vehicleDetail, POST as vehicleAction } from "../src/app/api/gate/vehicles/[id]/route";

type Who = { sub: string; role: string; employeeId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: "c", employeeId: who.employeeId });
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
/** HR limited to plant A: runs the plant A security desk only. */
const GUARD: Who = { sub: "u-guard", role: "HR", employeeId: "e-guard" };
const HOST: Who = { sub: "u-host", role: "EMPLOYEE", employeeId: "e-host" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const OTHER: Who = { sub: "u-other", role: "EMPLOYEE", employeeId: "e-other" };

const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const year = () => new Date().toLocaleString("en-CA", { timeZone: "Asia/Kolkata", year: "numeric" });

describe("gate: visitor and vehicle passes (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  const get = async (who: Who, handler: (r: Request, c: never) => Promise<Response>, path: string, c?: unknown) => { actAs(who); return json(await handler(req("GET", path), c as never)); };
  const invite = async (who: Who, body: Record<string, unknown>) => { actAs(who); return json(await createVisitor(req("POST", "/api/gate/visitors", body), undefined)); };
  const act = async (who: Who, id: string, body: Record<string, unknown>) => { actAs(who); return json(await visitorAction(req("POST", `/api/gate/visitors/${id}`, body), ctx(id))); };
  const vehicle = async (who: Who, body: Record<string, unknown>) => { actAs(who); return json(await createVehicle(req("POST", "/api/gate/vehicles", body), undefined)); };
  const vact = async (who: Who, id: string, body: Record<string, unknown>) => { actAs(who); return json(await vehicleAction(req("POST", `/api/gate/vehicles/${id}`, body), ctx(id))); };
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const visitorBody = (overrides: Record<string, unknown> = {}) => ({
    visitor: { name: "Ravi Kulkarni", phone: "98765 43210", organisation: "Acme Valves" },
    locationId: "plant-a", purpose: "Valve supplier meeting", expectedAt: inMinutes(10), validTo: inMinutes(240), items: [{ name: "Laptop", serialNo: "LT-77" }],
    ...overrides,
  });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-gate-"));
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

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-guard", "HR"), user("u-host", "EMPLOYEE"), user("u-mgr", "MANAGER"), user("u-other", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-guard", locationId: "plant-a" } });
    const employee = (id: string, userId: string | null, managerId: string | null = null, locationId = "plant-a") =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId, locationId, baseSalary: 30000 });
    await db.employee.create({ data: employee("e-mgr", "u-mgr") });
    await db.employee.createMany({ data: [employee("e-hr", "u-hr"), employee("e-guard", "u-guard"), employee("e-host", "u-host", "e-mgr"), employee("e-other", "u-other", null, "plant-b")] });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let firstPassId = "";
  let visitorId = "";

  it("an invite goes to VISITOR_PASS approval with a sequential pass number and keeps only the last 4 ID characters", async () => {
    const created = await invite(HOST, visitorBody({ visitor: { name: "Ravi Kulkarni", phone: "98765 43210", organisation: "Acme Valves", idType: "AADHAAR", idNumber: "1234 5678 9012" } }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    firstPassId = created.body.pass.id;
    visitorId = created.body.pass.visitor.id;
    expect(created.body.pass).toMatchObject({ status: "PENDING", passNo: `VIS/${year()}/000001`, plant: { name: "Plant A" }, host: { id: "e-host" } });
    expect(created.body.pass.visitor).toMatchObject({ idNumberLast4: "9012", phone: "9876543210" });
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: created.body.pass.approvalRequestId } });
    expect(approval).toMatchObject({ module: "VISITOR_PASS", entityType: "VisitorPass", entityId: firstPassId, subjectEmployeeId: "e-host", locationId: "plant-a" });
    expect(approval.title).not.toContain("9876543210");

    // Same visitor whichever way the phone is typed; numbering continues.
    const second = await invite(HOST, visitorBody({ visitor: { name: "Ravi Kulkarni", phone: "+91 98765-43210" } }));
    expect(second.status).toBe(201);
    expect(second.body.pass.visitor.id).toBe(visitorId);
    expect(second.body.pass.passNo).toBe(`VIS/${year()}/000002`);
    expect(await db.visitor.count()).toBe(1);

    // The full ID number is stored nowhere: not on the visitor, not in the audit trail.
    const raw = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT (SELECT count(*) FROM "Visitor" v WHERE row_to_json(v)::text LIKE '%5678%9012%')::int
      + (SELECT count(*) FROM "AuditLog" a WHERE a."metaJson"::text LIKE '%5678%9012%')::int AS n`);
    expect(raw[0].n).toBe(0);
    expect((await db.visitor.findUniqueOrThrow({ where: { id: visitorId } })).idNumberLast4).toBe("9012");
  });

  it("refuses invites outside the inviter's scope and keeps the desk per plant", async () => {
    expect((await invite(HOST, visitorBody({ hostEmployeeId: "e-other" }))).status).toBe(403);
    expect((await invite(HOST, visitorBody({ expectedAt: undefined }))).status).toBe(400);
    expect((await invite(HOST, visitorBody({ validTo: inMinutes(5) }))).status).toBe(400);
    expect((await invite(HOST, visitorBody({ visitor: { name: "X Y", phone: "12" } }))).status).toBe(400);
    expect((await invite(HOST, visitorBody({ locationId: "nope" }))).status).toBe(404);
    // A plain employee is not a desk.
    expect((await get(HOST, listVisitors, "/api/gate/visitors?view=desk")).status).toBe(403);
    expect((await invite(HOST, visitorBody({ walkIn: true, approveNow: true }))).status).toBe(403);
    const caps = await get(GUARD, capabilities, "/api/gate");
    expect(caps.body.desk.plants.map((p: { id: string }) => p.id)).toEqual(["plant-a"]);
    expect((await get(HOST, capabilities, "/api/gate")).body.desk).toBeNull();
    // HR invites on behalf of a host: hosts search reaches them; the guard's desk at plant B is refused.
    expect((await get(HR, hosts, "/api/gate/hosts?q=e-host")).body.hosts.map((h: { id: string }) => h.id)).toEqual(["e-host"]);
    expect((await get(GUARD, listVisitors, "/api/gate/visitors?view=desk&locationId=plant-b")).status).toBe(404);
  });

  it("check-in needs an approved pass, the safety briefing and the right plant", async () => {
    expect((await act(GUARD, firstPassId, { action: "check-in", safetyBriefed: true })).status).toBe(409); // still pending
    const pass = await db.visitorPass.findUniqueOrThrow({ where: { id: firstPassId } });
    await decide(ADMIN, pass.approvalRequestId!, "APPROVE");
    expect((await db.visitorPass.findUniqueOrThrow({ where: { id: firstPassId } })).status).toBe("APPROVED");

    expect((await act(HOST, firstPassId, { action: "check-in", safetyBriefed: true })).status).toBe(403); // not a desk
    expect((await act(GUARD, firstPassId, { action: "check-in", safetyBriefed: false })).status).toBe(400);
    const inside = await act(GUARD, firstPassId, { action: "check-in", safetyBriefed: true });
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect(inside.body.pass).toMatchObject({ status: "CHECKED_IN", safetyBriefed: true });
    expect(await db.notification.count({ where: { userId: "u-host", title: { contains: "checked in" } } })).toBe(1);
    expect((await act(GUARD, firstPassId, { action: "check-in", safetyBriefed: true })).status).toBe(409);

    const desk = await get(GUARD, listVisitors, "/api/gate/visitors?view=desk");
    const row = desk.body.passes.find((p: { id: string }) => p.id === firstPassId);
    expect(row).toMatchObject({ status: "CHECKED_IN", visitor: { phone: "9876543210" } });

    const out = await act(GUARD, firstPassId, { action: "check-out" });
    expect(out.body.pass.status).toBe("CHECKED_OUT");
    expect((await act(GUARD, firstPassId, { action: "check-out" })).status).toBe(409);
  });

  it("a pass for later cannot be checked in early; rejection and withdrawal close it", async () => {
    const later = await invite(HOST, visitorBody({ expectedAt: inMinutes(24 * 60), validTo: inMinutes(26 * 60) }));
    await decide(ADMIN, later.body.pass.approvalRequestId, "APPROVE");
    const early = await act(GUARD, later.body.pass.id, { action: "check-in", safetyBriefed: true });
    expect(early.status).toBe(409);
    expect(early.body.error).toContain("opens");

    const rejected = await invite(HOST, visitorBody());
    await decide(ADMIN, rejected.body.pass.approvalRequestId, "REJECT", "No meeting planned that day");
    expect((await db.visitorPass.findUniqueOrThrow({ where: { id: rejected.body.pass.id } })).status).toBe("REJECTED");

    const withdrawn = await invite(HOST, visitorBody());
    expect((await act(OTHER, withdrawn.body.pass.id, { action: "cancel", reason: "Not mine to cancel" })).status).toBe(404);
    const cancelled = await act(HOST, withdrawn.body.pass.id, { action: "cancel", reason: "Supplier postponed the visit" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.pass.status).toBe("CANCELLED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: withdrawn.body.pass.approvalRequestId } })).status).toBe("CANCELLED");
  });

  it("HR invites on behalf of a host: the reporting-manager approver sees the pass without the phone and the host is told", async () => {
    const policy = await db.approvalPolicy.create({ data: { companyId: "c", module: "VISITOR_PASS", name: "Host's manager", steps: { create: [{ level: 1, approverType: "REPORTING_MANAGER" }] } } });
    const created = await invite(HR, visitorBody({ hostEmployeeId: "e-host" }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.pass.id;
    const asManager = await get(MGR, visitorDetail, `/api/gate/visitors/${id}`, ctx(id));
    expect(asManager.status).toBe(200);
    expect(asManager.body.pass.visitor.phone).toBeNull();
    expect((await get(OTHER, visitorDetail, `/api/gate/visitors/${id}`, ctx(id))).status).toBe(404);
    expect((await get(HOST, visitorDetail, `/api/gate/visitors/${id}`, ctx(id))).body.pass.visitor.phone).toBe("9876543210");

    await decide(MGR, created.body.pass.approvalRequestId, "APPROVE");
    expect((await db.visitorPass.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");
    expect(await db.notification.count({ where: { userId: "u-host", title: { contains: "approved" } } })).toBe(1);
    await db.approvalPolicy.delete({ where: { id: policy.id } });
  });

  it("expires a pass whose window passed without check-in, also when approved late", async () => {
    const open = await invite(HOST, visitorBody());
    const pendingLate = await invite(HOST, visitorBody());
    const past = new Date(Date.now() - 60_000);
    await decide(ADMIN, open.body.pass.approvalRequestId, "APPROVE");
    await db.visitorPass.updateMany({ where: { id: { in: [open.body.pass.id, pendingLate.body.pass.id] } }, data: { expectedAt: new Date(Date.now() - 5 * 3600_000), validTo: past } });
    const mine = await get(HOST, listVisitors, "/api/gate/visitors");
    const statuses = Object.fromEntries(mine.body.passes.map((p: { id: string; status: string }) => [p.id, p.status]));
    expect(statuses[open.body.pass.id]).toBe("EXPIRED");
    expect(statuses[pendingLate.body.pass.id]).toBe("EXPIRED");
    // Deciding the stale approval leaves the pass expired.
    await decide(ADMIN, pendingLate.body.pass.approvalRequestId, "APPROVE");
    expect((await db.visitorPass.findUniqueOrThrow({ where: { id: pendingLate.body.pass.id } })).status).toBe("EXPIRED");
    expect((await act(GUARD, open.body.pass.id, { action: "check-in", safetyBriefed: true })).status).toBe(409);
  });

  it("walk-in at the desk: approved on the spot (audited) or sent for approval; never at another plant", async () => {
    const spot = await invite(GUARD, { visitor: { name: "Courier Sunil", phone: "9000000001" }, locationId: "plant-a", hostEmployeeId: "e-other", purpose: "Document delivery", walkIn: true, approveNow: true });
    expect(spot.status, JSON.stringify(spot.body)).toBe(201);
    expect(spot.body.pass.status).toBe("APPROVED");
    expect(spot.body.pass.approvalRequestId).toBeNull();
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "VISITOR_WALK_IN", entityId: spot.body.pass.id } });
    expect(audit.metaJson).toMatchObject({ walkIn: true, approvedOnSpot: true });
    expect(await db.notification.count({ where: { userId: "u-other", title: { contains: "at the Plant A gate" } } })).toBe(1);
    const checked = await act(GUARD, spot.body.pass.id, { action: "check-in", safetyBriefed: true, idType: "DRIVING_LICENCE", idNumber: "MH1220110012345" });
    expect(checked.body.pass.visitor.idNumberLast4).toBe("2345");

    const queued = await invite(GUARD, { visitor: { name: "Walk In Two", phone: "9000000002" }, locationId: "plant-a", hostEmployeeId: "e-host", purpose: "Job enquiry", walkIn: true });
    expect(queued.body.pass.status).toBe("PENDING");
    expect(queued.body.pass.approvalRequestId).toBeTruthy();

    expect((await invite(GUARD, { visitor: { name: "Wrong Plant", phone: "9000000003" }, locationId: "plant-b", hostEmployeeId: "e-other", purpose: "Delivery", walkIn: true, approveNow: true })).status).toBe(403);
    expect((await invite(HOST, visitorBody({ approveNow: true }))).status).toBe(400);
  });

  it("a blacklisted visitor is refused and their approved passes are void", async () => {
    const approved = await invite(HOST, visitorBody());
    await decide(ADMIN, approved.body.pass.approvalRequestId, "APPROVE");
    expect((await act(GUARD, approved.body.pass.id, { action: "blacklist", blacklisted: true, reason: "Misbehaved with staff" })).status).toBe(403); // plant-limited desk
    const blocked = await act(HR, approved.body.pass.id, { action: "blacklist", blacklisted: true, reason: "Misbehaved with staff" });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect((await db.visitorPass.findUniqueOrThrow({ where: { id: approved.body.pass.id } })).status).toBe("CANCELLED");
    const refused = await invite(HOST, visitorBody());
    expect(refused.status).toBe(403);
    const lookup = await get(GUARD, listVisitors, "/api/gate/visitors?view=lookup&phone=%2B919876543210");
    expect(lookup.body.visitor).toMatchObject({ id: visitorId, blacklisted: true });
    await act(HR, approved.body.pass.id, { action: "blacklist", blacklisted: false, reason: "Cleared after inquiry" });
    expect((await invite(HOST, visitorBody())).status).toBe(201);
  });

  it("vehicle pass: normalised number, approval, gate in and out with net weight, per-plant desk and expiry", async () => {
    const created = await vehicle(HOST, { locationId: "plant-a", vehicleNo: "mh 12-ab 1234", vehicleType: "TRUCK", driverName: "Baban Shinde", driverPhone: "9822001100", transporter: "Shree Roadways", purpose: "DELIVERY", material: [{ description: "Steel coils", qty: 12, unit: "NOS" }], expectedAt: inMinutes(30) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.pass.id;
    expect(created.body.pass).toMatchObject({ vehicleNo: "MH12AB1234", passNo: `VEH/${year()}/000001`, status: "PENDING" });
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: created.body.pass.approvalRequestId } });
    expect(approval).toMatchObject({ module: "VEHICLE_PASS", entityId: id });
    expect(approval.title).not.toContain("9822001100");
    expect((await vehicle(HOST, { locationId: "plant-a", vehicleNo: "MH12", vehicleType: "SHIP", driverName: "X Y", purpose: "DELIVERY", expectedAt: inMinutes(30) })).status).toBe(400);

    expect((await vact(GUARD, id, { action: "in", weightKg: 15000 })).status).toBe(409);
    await decide(ADMIN, created.body.pass.approvalRequestId, "APPROVE");
    expect((await vact(HOST, id, { action: "in" })).status).toBe(403);
    const gateIn = await vact(GUARD, id, { action: "in", weightKg: 15000 });
    expect(gateIn.status, JSON.stringify(gateIn.body)).toBe(200);
    expect(gateIn.body.pass).toMatchObject({ status: "CHECKED_IN", inWeightKg: 15000, netWeightKg: null });

    const desk = await get(GUARD, listVehicles, "/api/gate/vehicles?view=desk");
    expect(desk.body.passes.find((p: { id: string }) => p.id === id)).toMatchObject({ status: "CHECKED_IN", driverPhone: "9822001100" });
    // Plant B vehicle is not on the plant A desk.
    const elsewhere = await vehicle(OTHER, { locationId: "plant-b", vehicleNo: "MH14XY0001", vehicleType: "TEMPO", driverName: "Raju More", purpose: "DISPATCH", expectedAt: inMinutes(30) });
    expect((await get(GUARD, listVehicles, "/api/gate/vehicles?view=desk")).body.passes.map((p: { id: string }) => p.id)).not.toContain(elsewhere.body.pass.id);
    expect(elsewhere.body.pass.passNo).toBe(`VEH/${year()}/000002`);
    // Another employee sees the pass only through its approval chain, never the driver's phone.
    expect((await get(OTHER, vehicleDetail, `/api/gate/vehicles/${id}`, ctx(id))).status).toBe(404);

    const gateOut = await vact(GUARD, id, { action: "out", weightKg: 5000 });
    expect(gateOut.body.pass).toMatchObject({ status: "CHECKED_OUT", outWeightKg: 5000, netWeightKg: 10000 });
    expect((await vact(GUARD, id, { action: "out" })).status).toBe(409);

    await db.vehiclePass.update({ where: { id: elsewhere.body.pass.id }, data: { expectedAt: new Date(Date.now() - 25 * 3600_000) } });
    const mine = await get(OTHER, listVehicles, "/api/gate/vehicles");
    expect(mine.body.passes.find((p: { id: string }) => p.id === elsewhere.body.pass.id).status).toBe("EXPIRED");
  });

  it("vehicle at the gate approved on the spot; requester may withdraw a pending one", async () => {
    const spot = await vehicle(GUARD, { locationId: "plant-a", vehicleNo: "KA01AA0001", vehicleType: "CAR", driverName: "Guest Driver", purpose: "VISIT", walkIn: true, approveNow: true });
    expect(spot.body.pass.status).toBe("APPROVED");
    expect((await vact(GUARD, spot.body.pass.id, { action: "in" })).body.pass.status).toBe("CHECKED_IN");
    const pending = await vehicle(HOST, { locationId: "plant-a", vehicleNo: "KA01AA0002", vehicleType: "TEMPO", driverName: "Some Driver", purpose: "OTHER", expectedAt: inMinutes(60) });
    expect((await vact(OTHER, pending.body.pass.id, { action: "cancel", reason: "Not my vehicle" })).status).toBe(404);
    const cancelled = await vact(HOST, pending.body.pass.id, { action: "cancel", reason: "Delivery moved to next week" });
    expect(cancelled.body.pass.status).toBe("CANCELLED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.body.pass.approvalRequestId } })).status).toBe("CANCELLED");
  });
});
