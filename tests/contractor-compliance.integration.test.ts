import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Contractor compliance against the real migrations: licences, CLRA headcount
// breaches, PF/ESI challans submitted through the provider portal and
// verified by HR, and the provider seeing only its own records.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", companyId: "c", contractorId: undefined as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: undefined, name: "User", tokenVersion: 0, loginMethod: "password", contractorId: shared.contractorId });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as dashboard } from "../src/app/api/contractors/compliance/route";
import { GET as listLicences, POST as addLicence } from "../src/app/api/contractors/compliance/licences/route";
import { PATCH as editLicence, POST as licenceAction, DELETE as removeLicence } from "../src/app/api/contractors/compliance/licences/[id]/route";
import { GET as listChallans, POST as submitChallan } from "../src/app/api/contractors/compliance/challans/route";
import { POST as reviewChallan } from "../src/app/api/contractors/compliance/challans/[id]/route";
import { GET as mine } from "../src/app/api/contractors/compliance/mine/route";
import { companyDay } from "../src/lib/lifecycle";
import { addMonths } from "../src/lib/contractor-compliance";
import { clearModuleCache } from "../src/lib/modules";

type Who = { sub: string; role: string; contractorId?: string };
const HR: Who = { sub: "u-hr", role: "HR" };
const HR2: Who = { sub: "u-hr2", role: "HR" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER" };
const P1: Who = { sub: "u-p1", role: "CONTRACTOR", contractorId: "p1" };
const P2: Who = { sub: "u-p2", role: "CONTRACTOR", contractorId: "p2" };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.contractorId = who.contractorId; shared.companyId = "c"; };

const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
type Handler = (r: Request, c: never) => Promise<Response>;
const call = async (who: Who, handler: Handler, method: string, path: string, body?: unknown, c?: unknown) => { actAs(who); return json(await handler(req(method, path, body), c as never)); };

describe("contractor compliance (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let today: Date;
  let iso: (offsetDays: number) => string;
  let month: string;
  let twoBack: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-contractor-compliance-"));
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
    clearModuleCache();

    await db.company.create({ data: { id: "c", name: "Company", code: "C", modulesJson: { contractors: true } } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-hr", "HR"), user("u-hr2", "HR"), user("u-mgr", "MANAGER"), user("u-p1", "CONTRACTOR"), user("u-p2", "CONTRACTOR")] });
    await db.contractor.create({ data: { id: "p1", companyId: "c", name: "Shakti Manpower", userId: "u-p1" } });
    await db.contractor.create({ data: { id: "p2", companyId: "c", name: "Other Manpower", userId: "u-p2" } });

    today = await companyDay("c", db);
    iso = (offsetDays) => new Date(today.getTime() + offsetDays * 86400_000).toISOString().slice(0, 10);
    month = today.toISOString().slice(0, 7);
    twoBack = addMonths(month, -2);

    const worker = (id: string, locationId: string) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Worker", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), employmentType: "CONTRACT" as const, locationId });
    // p1: 3 at plant A and 1 at plant B this month; 2 deployed two months back.
    await db.employee.createMany({ data: [worker("a1", "plant-a"), worker("a2", "plant-a"), worker("a3", "plant-a"), worker("b1", "plant-b")] });
    // p2: 25 at plant B with no CLRA licence.
    await db.employee.createMany({ data: Array.from({ length: 25 }, (_, i) => worker(`q${i}`, "plant-b")) });
    const roster = (contractorId: string, employeeId: string, m: string) => ({ contractorId, employeeId, name: employeeId, date: new Date(`${m}-01T00:00:00.000Z`) });
    await db.contractorWorker.createMany({ data: [...["a1", "a2", "a3", "b1"].map((e) => roster("p1", e, month)), roster("p1", "a1", twoBack), roster("p1", "a2", twoBack)] });
    await db.contractorWorker.createMany({ data: Array.from({ length: 25 }, (_, i) => roster("p2", `q${i}`, month)) });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let clraId = "";

  it("HR keeps licences; a CLRA licence needs validity and a worker limit; editing clears verification", async () => {
    expect((await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "CLRA_LICENCE", number: "CLRA/MH/1" })).status).toBe(400);
    expect((await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "PF_CODE", number: "MHBAN0012345", maxWorkers: 5 })).status).toBe(400);
    expect((await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "CLRA_LICENCE", number: "CLRA/MH/1", validTo: iso(200), issuedOn: iso(300), maxWorkers: 2 })).status).toBe(400);
    const clra = await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "CLRA_LICENCE", number: "CLRA/MH/1", locationId: "plant-a", issuedOn: iso(-100), validTo: iso(200), maxWorkers: 2 });
    expect(clra.status, JSON.stringify(clra.body)).toBe(201);
    clraId = clra.body.licence.id;
    expect((await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "PF_CODE", number: "MHBAN0012345", validTo: iso(10) })).status).toBe(201);
    expect((await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "WC_POLICY", number: "WC-2025-77", validTo: iso(-1) })).status).toBe(201);

    const verified = await call(HR, licenceAction, "POST", `/api/contractors/compliance/licences/${clraId}`, { action: "verify" }, ctx(clraId));
    expect(verified.body.licence.verifiedById).toBe("u-hr");
    expect((await call(HR, licenceAction, "POST", `/api/contractors/compliance/licences/${clraId}`, { action: "verify" }, ctx(clraId))).status).toBe(409);
    await db.contractorLicence.update({ where: { id: clraId }, data: { alertedAt: new Date() } });
    const edited = await call(HR, editLicence, "PATCH", `/api/contractors/compliance/licences/${clraId}`, { validTo: iso(220) }, ctx(clraId));
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.licence).toMatchObject({ verifiedById: null, verifiedAt: null, alertedAt: null, maxWorkers: 2 });
    await call(HR, licenceAction, "POST", `/api/contractors/compliance/licences/${clraId}`, { action: "verify" }, ctx(clraId));

    const listed = await call(HR, listLicences, "GET", "/api/contractors/compliance/licences?contractorId=p1");
    expect(Object.fromEntries(listed.body.licences.map((l: { kind: string; status: string }) => [l.kind, l.status]))).toEqual({ CLRA_LICENCE: "VALID", PF_CODE: "EXPIRING", WC_POLICY: "EXPIRED" });
    const temp = await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p2", kind: "GST", number: "27AAAAA0000A1Z5" });
    expect((await call(HR, removeLicence, "DELETE", `/api/contractors/compliance/licences/${temp.body.licence.id}`, undefined, ctx(temp.body.licence.id))).status).toBe(200);
    expect(await db.contractorLicence.count({ where: { contractorId: "p2" } })).toBe(0);
  });

  it("dashboard flags the headcount breach, the unlicensed plant, licence expiry and missing challans", async () => {
    const view = await call(HR, dashboard, "GET", "/api/contractors/compliance");
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const p1 = view.body.rows.find((r: { contractor: { id: string } }) => r.contractor.id === "p1");
    const p2 = view.body.rows.find((r: { contractor: { id: string } }) => r.contractor.id === "p2");
    expect(p1.headcount.total).toBe(4);
    expect(p1.breaches).toEqual([expect.objectContaining({ licenceId: clraId, locationId: "plant-a", maxWorkers: 2, count: 3 })]);
    expect(p1.unlicensed).toEqual([]); // plant B has 1 worker, below the CLRA threshold
    const types = p1.warnings.map((w: { type: string }) => w.type).sort();
    expect(types).toEqual(["CHALLAN_MISSING", "CHALLAN_MISSING", "HEADCOUNT_BREACH", "LICENCE_EXPIRED", "LICENCE_EXPIRING"]);
    expect(p1.challanGaps).toEqual(expect.arrayContaining([{ month: twoBack, kind: "PF", state: "MISSING" }, { month: twoBack, kind: "ESI", state: "MISSING" }]));
    expect(p1.status).toBe("ACTION");
    expect(p2.unlicensed).toEqual([expect.objectContaining({ locationId: "plant-b", count: 25 })]);
    expect(p2.warnings.map((w: { type: string }) => w.type)).toEqual(["NO_CLRA_LICENCE"]);
    expect(view.body.totals).toMatchObject({ contractors: 2, breaches: 1, expired: 1, expiring: 1, missingChallans: 2 });

    // A raised threshold no longer flags p2's plant.
    const relaxed = await call(HR, dashboard, "GET", "/api/contractors/compliance?threshold=50&contractorId=p2");
    expect(relaxed.body.rows[0].unlicensed).toEqual([]);
  });

  it("only HR (and not providers or managers) sees the dashboard and keeps licences; the module switch applies", async () => {
    expect((await call(MGR, dashboard, "GET", "/api/contractors/compliance")).status).toBe(403);
    expect((await call(P1, dashboard, "GET", "/api/contractors/compliance")).status).toBe(403);
    expect((await call(P1, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "GST", number: "27AAAAA0000A1Z5" })).status).toBe(403);
    expect((await call(P1, licenceAction, "POST", `/api/contractors/compliance/licences/${clraId}`, { action: "verify" }, ctx(clraId))).status).toBe(403);
    await db.company.update({ where: { id: "c" }, data: { modulesJson: {} } });
    clearModuleCache();
    expect((await call(HR, dashboard, "GET", "/api/contractors/compliance")).status).toBe(403);
    expect((await call(P1, mine, "GET", "/api/contractors/compliance/mine")).status).toBe(403);
    await db.company.update({ where: { id: "c" }, data: { modulesJson: { contractors: true } } });
    clearModuleCache();
  });

  let pfId = "";

  it("a provider submits its challan through the portal; HR rejects with remarks, the provider resubmits, HR verifies", async () => {
    const challan = { kind: "PF", month: twoBack, amount: 25400.5, workerCount: 2, challanRef: "TRRN1234567", paidOn: iso(-1) };
    expect((await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", { ...challan, month: addMonths(month, 1) })).status).toBe(400);
    expect((await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", { ...challan, paidOn: iso(2) })).status).toBe(400);
    const submitted = await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", { ...challan, contractorId: "p2" });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    pfId = submitted.body.challan.id;
    // The provider is taken from the session, never from the request.
    expect(submitted.body.challan).toMatchObject({ contractorId: "p1", status: "SUBMITTED", amount: 25400.5 });
    expect(await db.notification.count({ where: { userId: "u-hr", title: { contains: "Shakti Manpower submitted the PF challan" } } })).toBe(1);

    expect((await call(HR, reviewChallan, "POST", `/api/contractors/compliance/challans/${pfId}`, { action: "reject" }, ctx(pfId))).status).toBe(400);
    expect((await call(P1, reviewChallan, "POST", `/api/contractors/compliance/challans/${pfId}`, { action: "verify" }, ctx(pfId))).status).toBe(403);
    const rejected = await call(HR, reviewChallan, "POST", `/api/contractors/compliance/challans/${pfId}`, { action: "reject", remarks: "Worker count does not match the ECR" }, ctx(pfId));
    expect(rejected.body.challan).toMatchObject({ status: "REJECTED", remarks: "Worker count does not match the ECR" });
    expect(await db.notification.count({ where: { userId: "u-p1", title: { contains: "rejected" } } })).toBe(1);
    const gaps = (await call(HR, dashboard, "GET", "/api/contractors/compliance?contractorId=p1")).body.rows[0].challanGaps;
    expect(gaps).toEqual(expect.arrayContaining([{ month: twoBack, kind: "PF", state: "REJECTED" }]));

    const again = await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", { ...challan, challanRef: "TRRN7654321" });
    expect(again.status).toBe(201);
    expect(again.body.challan).toMatchObject({ id: pfId, status: "SUBMITTED", challanRef: "TRRN7654321", remarks: null });
    const verified = await call(HR, reviewChallan, "POST", `/api/contractors/compliance/challans/${pfId}`, { action: "verify" }, ctx(pfId));
    expect(verified.body.challan.status).toBe("VERIFIED");
    expect((await call(HR, reviewChallan, "POST", `/api/contractors/compliance/challans/${pfId}`, { action: "verify" }, ctx(pfId))).status).toBe(409);
    expect((await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", challan)).status).toBe(409);
  });

  it("HR may record a challan for a provider but not verify its own entry", async () => {
    const recorded = await call(HR, submitChallan, "POST", "/api/contractors/compliance/challans", { contractorId: "p1", kind: "ESI", month: twoBack, amount: 3100, workerCount: 2, challanRef: "ESIC-99881", paidOn: iso(-3) });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    const id = recorded.body.challan.id;
    expect((await call(HR, reviewChallan, "POST", `/api/contractors/compliance/challans/${id}`, { action: "verify" }, ctx(id))).status).toBe(403);
    expect((await call(HR2, reviewChallan, "POST", `/api/contractors/compliance/challans/${id}`, { action: "verify" }, ctx(id))).body.challan.status).toBe("VERIFIED");
    expect((await call(MGR, submitChallan, "POST", "/api/contractors/compliance/challans", { contractorId: "p1", kind: "ESI", month, amount: 1, workerCount: 1, challanRef: "X-1234", paidOn: iso(0) })).status).toBe(403);
    const after = (await call(HR, dashboard, "GET", "/api/contractors/compliance?contractorId=p1")).body.rows[0];
    expect(after.challanGaps).toEqual([]);
  });

  it("a provider sees only its own licences and challans", async () => {
    await call(P2, submitChallan, "POST", "/api/contractors/compliance/challans", { kind: "PF", month, amount: 90000, workerCount: 25, challanRef: "TRRN-P2-1", paidOn: iso(0) });
    const own = await call(P1, listChallans, "GET", "/api/contractors/compliance/challans?contractorId=p2");
    expect(own.status).toBe(200);
    expect(own.body.challans.length).toBeGreaterThan(0);
    expect(own.body.challans.every((c: { contractorId: string }) => c.contractorId === "p1")).toBe(true);
    expect(own.body.challans.find((c: { id: string }) => c.id === pfId)).toMatchObject({ rosterSize: 2, workerCount: 2 });

    const portal = await call(P1, mine, "GET", "/api/contractors/compliance/mine");
    expect(portal.status, JSON.stringify(portal.body)).toBe(200);
    expect(portal.body.contractor.id).toBe("p1");
    expect(portal.body.licences.map((l: { kind: string }) => l.kind).sort()).toEqual(["CLRA_LICENCE", "PF_CODE", "WC_POLICY"]);
    expect(portal.body.headcount.total).toBe(4);
    expect(portal.body.warnings.map((w: { type: string }) => w.type)).toContain("HEADCOUNT_BREACH");
    expect(portal.body.challans.every((c: { contractorId: string }) => c.contractorId === "p1")).toBe(true);
    const p2view = await call(P2, mine, "GET", "/api/contractors/compliance/mine");
    expect(p2view.body.licences).toEqual([]);
    expect(p2view.body.challans.map((c: { challanRef: string }) => c.challanRef)).toEqual(["TRRN-P2-1"]);

    // HR's list shows every provider, filterable.
    const pending = await call(HR, listChallans, "GET", "/api/contractors/compliance/challans?status=SUBMITTED");
    expect(pending.body.challans.map((c: { contractorName: string }) => c.contractorName)).toEqual(["Other Manpower"]);
    expect((await call(MGR, listChallans, "GET", "/api/contractors/compliance/challans")).status).toBe(403);
    // An employee login can never use the portal endpoints.
    expect((await call(MGR, mine, "GET", "/api/contractors/compliance/mine")).status).toBe(403);
  });
});
