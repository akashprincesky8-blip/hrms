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
 * Asset register, issue / return / lost, recovery approvals (book value x
 * condition, capped; minimum-service rule) and the F&F hook, against the real
 * migrations (including the one-open-recovery partial index).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", employeeId: "e-hr" as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/asset-recovery";
import { companyDay } from "../src/lib/lifecycle";
import { GET as listAssets, POST as createAsset } from "../src/app/api/assets/route";
import { POST as assetAction } from "../src/app/api/assets/[id]/route";
import { GET as mine, POST as acknowledge } from "../src/app/api/assets/mine/route";
import { GET as listRecoveries, POST as proposeRecovery } from "../src/app/api/assets/recoveries/route";
import { POST as recoveryAction } from "../src/app/api/assets/recoveries/[id]/route";
import { POST as settle } from "../src/app/api/settlements/route";
import { GET as preview } from "../src/app/api/settlements/preview/route";

type Who = { sub: string; role: string; employeeId?: string };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hrb", role: "HR" };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const NEW: Who = { sub: "u-new", role: "EMPLOYEE", employeeId: "e-new" };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("assets and asset recovery (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let today: Date;
  const firstOfMonthsAgo = (n: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - n, 1));

  const as = async <T,>(who: Who, fn: () => Promise<Response>) => { actAs(who); return json(await fn()) as Promise<{ status: number; body: T & { error?: string } }>; };
  const register = (who: Who, body: object) => as<{ asset: { id: string } }>(who, () => createAsset(req("POST", "/api/assets", body), undefined));
  const act = (who: Who, id: string, body: object) => as<{ assignmentId?: string; recovery?: { id: string; status: string; proposedAmount: number; approvalRequestId: string } | null; working?: { cap: number } }>(who, () => assetAction(req("POST", `/api/assets/${id}`, body), { params: Promise.resolve({ id }) }));
  const recAct = (who: Who, id: string, body: object) => as(who, () => recoveryAction(req("POST", `/api/assets/recoveries/${id}`, body), { params: Promise.resolve({ id }) }));
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: { sub: who.sub, role: who.role, companyId: "c", employeeId: who.employeeId } as ApprovalSession, decision, comment }));
  const exit = (who: Who, body: object) => as(who, () => settle(req("POST", "/api/settlements", body), undefined));
  const look = (who: Who, code: string) => as<{ amount: number; computed: { proposedNet: number; assets: { amount: number; recoveries: { id: string; amount: number }[]; pending: unknown[]; unreturned: unknown[] } } & Record<string, unknown> }>(who, () => preview(req("GET", `/api/settlements/preview?code=${code}`), undefined));

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-assets-"));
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
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26 } } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrb", "HR"), user("u-new", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "plant-b" } });
    today = await companyDay("c", db);
    const person = (id: string, userId: string | null, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2015-01-01"), userId, locationId: "plant-a", baseSalary: 26000, ...extra });
    await db.employee.createMany({ data: [
      person("e-hr", "u-hr"),
      person("e-old", null),
      // Joined two months ago: below the default six-month minimum service.
      person("e-new", "u-new", { dateOfJoining: firstOfMonthsAgo(2) }),
    ] });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  const ids: Record<string, string> = {};

  it("registers assets at allowed plants only", async () => {
    // 36000 straight line over 36 months, bought 12 months ago: book value 24000 today.
    const laptop = await register(HR, { name: "Laptop", category: "IT", assetTag: "LT-1", purchaseDate: iso(firstOfMonthsAgo(12)), purchaseCost: 36000, depreciationMethod: "SLM", usefulLifeMonths: 36, locationId: "plant-a" });
    expect(laptop.status, JSON.stringify(laptop.body)).toBe(201);
    ids.laptop = laptop.body.asset.id;
    ids.drill = (await register(HR, { name: "Drill", category: "Tools", assetTag: "TL-1", purchaseCost: 10000, locationId: "plant-a" })).body.asset.id;
    ids.helmet = (await register(HR, { name: "Helmet", category: "PPE", assetTag: "PPE-1", purchaseCost: 12000, locationId: "plant-a" })).body.asset.id;
    ids.radio = (await register(HR, { name: "Radio", category: "IT", assetTag: "RD-1", purchaseCost: 2000, locationId: "plant-a" })).body.asset.id;
    expect((await register(HR, { name: "Laptop", category: "IT", assetTag: "lt-1", locationId: "plant-a" })).status).toBe(409);
    expect((await register(HR, { name: "Lathe", category: "Tools", depreciationMethod: "WDV", purchaseCost: 5000 })).status).toBe(400);
    // Plant-limited HR must choose its own plant and does not see plant A.
    expect((await register(HR_B, { name: "Gloves", category: "PPE" })).body.error).toMatch(/Choose the plant/);
    expect((await register(HR_B, { name: "Gloves", category: "PPE", locationId: "plant-a" })).status).toBe(404);
    const listed = await as<{ assets: { id: string; bookValue: number; status: string }[] }>(HR, () => listAssets(req("GET", "/api/assets"), undefined));
    expect(listed.body.assets.find((a) => a.id === ids.laptop)).toMatchObject({ bookValue: 24000, status: "IN_STOCK" });
    expect((await as<{ assets: unknown[] }>(HR_B, () => listAssets(req("GET", "/api/assets"), undefined))).body.assets).toHaveLength(0);
    expect((await act(HR_B, ids.laptop, { action: "issue", employeeCode: "E-OLD", condition: "GOOD" })).status).toBe(404);
    expect((await register(NEW, { name: "Pen", category: "Office" })).status).toBe(403);
  });

  it("issues to an employee, who acknowledges receipt", async () => {
    const issued = await act(HR, ids.helmet, { action: "issue", employeeCode: "E-NEW", condition: "NEW" });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(await db.asset.findUniqueOrThrow({ where: { id: ids.helmet } })).toMatchObject({ status: "ASSIGNED", isAssigned: true });
    expect((await act(HR, ids.helmet, { action: "issue", employeeCode: "E-OLD", condition: "GOOD" })).status).toBe(409);
    expect((await act(HR, ids.laptop, { action: "issue", employeeCode: "NOBODY", condition: "GOOD" })).status).toBe(404);
    expect(await db.notification.count({ where: { userId: "u-new" } })).toBe(1);

    // The employee sees only their own assets, and acknowledges once.
    const own = await as<{ assets: { id: string }[] }>(NEW, () => listAssets(req("GET", "/api/assets"), undefined));
    expect(own.body.assets.map((a) => a.id)).toEqual([ids.helmet]);
    const my = await as<{ assignments: { id: string; acknowledgedAt: string | null }[] }>(NEW, () => mine(req("GET", "/api/assets/mine"), undefined));
    expect(my.body.assignments).toHaveLength(1);
    ids.helmetIssue = my.body.assignments[0].id;
    expect((await as(NEW, () => acknowledge(req("POST", "/api/assets/mine", { action: "acknowledge", assignmentId: ids.helmetIssue }), undefined))).status).toBe(200);
    expect((await as(NEW, () => acknowledge(req("POST", "/api/assets/mine", { action: "acknowledge", assignmentId: ids.helmetIssue }), undefined))).status).toBe(409);
    expect((await db.assetAssignment.findUniqueOrThrow({ where: { id: ids.helmetIssue } })).acknowledgedAt).not.toBeNull();
  });

  it("below the minimum service, wear is recoverable at book value x factor; cancel and re-propose", async () => {
    // New employee returns the helmet with wear: 12000 x 0.25 = 3000 (below six months).
    const returned = await act(HR, ids.helmet, { action: "return", condition: "FAIR", raiseRecovery: true });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.recovery).toMatchObject({ status: "PENDING", proposedAmount: 3000 });
    expect(await db.asset.findUniqueOrThrow({ where: { id: ids.helmet } })).toMatchObject({ status: "IN_STOCK", isAssigned: false, condition: "FAIR" });
    const row = await db.assetRecovery.findUniqueOrThrow({ where: { id: returned.body.recovery!.id } });
    expect(row).toMatchObject({ employeeId: "e-new", assignmentId: ids.helmetIssue, reason: "Returned with wear" });
    expect([Number(row.bookValue), Number(row.conditionFactor)]).toEqual([12000, 0.25]);
    expect(row.serviceMonths).toBeLessThan(6);
    expect((row.workingJson as { belowMinService: boolean; rule: string }).belowMinService).toBe(true);
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
    expect(approval).toMatchObject({ module: "ASSET_RECOVERY", entityType: "AssetRecovery", entityId: row.id, subjectEmployeeId: "e-new", status: "PENDING" });

    // One open recovery per issue; the requester cancels through the engine.
    expect((await as(HR, () => proposeRecovery(req("POST", "/api/assets/recoveries", { assignmentId: ids.helmetIssue }), undefined))).status).toBe(409);
    expect((await recAct(HR, row.id, { action: "waive", reason: "Not approved yet" })).status).toBe(409);
    expect((await recAct(HR, row.id, { action: "cancel", reason: "Wrong condition recorded" })).status).toBe(200);
    expect((await db.assetRecovery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("CANCELLED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } })).status).toBe("CANCELLED");

    // Re-proposed lower (with a note), approved, then waived.
    expect((await as(HR, () => proposeRecovery(req("POST", "/api/assets/recoveries", { assignmentId: ids.helmetIssue, proposedAmount: 3500 }), undefined))).status).toBe(409);
    expect((await as(HR, () => proposeRecovery(req("POST", "/api/assets/recoveries", { assignmentId: ids.helmetIssue, proposedAmount: 2000 }), undefined))).status).toBe(400);
    const again = await as<{ recovery: { id: string; approvalRequestId: string; proposedAmount: number } }>(HR, () => proposeRecovery(req("POST", "/api/assets/recoveries", { assignmentId: ids.helmetIssue, proposedAmount: 2000, note: "First month on the job" }), undefined));
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.recovery.proposedAmount).toBe(2000);
    await decide(ADMIN, again.body.recovery.approvalRequestId, "APPROVE");
    const approved = await db.assetRecovery.findUniqueOrThrow({ where: { id: again.body.recovery.id } });
    expect(approved.status).toBe("APPROVED");
    expect(Number(approved.approvedAmount)).toBe(2000);
    expect((await recAct(HR, approved.id, { action: "waive", reason: "Management goodwill" })).status).toBe(200);
    expect((await db.assetRecovery.findUniqueOrThrow({ where: { id: approved.id } })).status).toBe("WAIVED");
    // The employee sees the recovery and its working.
    const my = await as<{ recoveries: { status: string; lines: string[] }[] }>(NEW, () => mine(req("GET", "/api/assets/mine"), undefined));
    expect(my.body.recoveries.map((r) => r.status).sort()).toEqual(["CANCELLED", "WAIVED"]);
    expect(my.body.recoveries[0].lines.join(" ")).toMatch(/Book value/);
  });

  it("at or above the minimum service, wear is free but damage is recovered, never above the cap", async () => {
    const issue = await act(HR, ids.laptop, { action: "issue", employeeCode: "E-OLD", condition: "GOOD" });
    ids.laptopIssue = issue.body.assignmentId!;
    // Preview of the cap: 24000 book value x 0.6 damaged = 14400.
    const peek = await as<{ working: { cap: number; eligible: boolean } }>(HR, () => listRecoveries(req("GET", `/api/assets/recoveries?preview=${ids.laptopIssue}&condition=DAMAGED`), undefined));
    expect(peek.body.working).toMatchObject({ cap: 14400, eligible: true });
    const fair = await as<{ working: { cap: number } }>(HR, () => listRecoveries(req("GET", `/api/assets/recoveries?preview=${ids.laptopIssue}&condition=FAIR`), undefined));
    expect(fair.body.working.cap).toBe(0);
    // HR cannot propose more than the computed cap; the return rolls back too.
    const over = await act(HR, ids.laptop, { action: "return", condition: "DAMAGED", proposedAmount: 20000 });
    expect(over.status).toBe(409);
    expect(over.body.error).toMatch(/cannot exceed the computed INR 14400\.00/);
    expect((await db.asset.findUniqueOrThrow({ where: { id: ids.laptop } })).status).toBe("ASSIGNED");
    const returned = await act(HR, ids.laptop, { action: "return", condition: "DAMAGED" });
    expect(returned.body.recovery).toMatchObject({ status: "PENDING", proposedAmount: 14400 });
    expect((await db.asset.findUniqueOrThrow({ where: { id: ids.laptop } })).status).toBe("IN_REPAIR");
    await decide(ADMIN, returned.body.recovery!.approvalRequestId, "APPROVE");
    expect(Number((await db.assetRecovery.findUniqueOrThrow({ where: { id: returned.body.recovery!.id } })).approvedAmount)).toBe(14400);

    // Wear above the minimum service: asking for a recovery raises nothing.
    ids.radioIssue = (await act(HR, ids.radio, { action: "issue", employeeCode: "E-OLD", condition: "GOOD" })).body.assignmentId!;
    const worn = await act(HR, ids.radio, { action: "return", condition: "FAIR", raiseRecovery: true });
    expect(worn.status).toBe(200);
    expect(worn.body.recovery).toBeNull();
    expect(worn.body.working?.cap).toBe(0);
  });

  it("marks a lost asset, rejects then re-proposes its recovery", async () => {
    ids.drillIssue = (await act(HR, ids.drill, { action: "issue", employeeCode: "E-OLD", condition: "GOOD" })).body.assignmentId!;
    const lost = await act(HR, ids.drill, { action: "lost", condition: "LOST", reason: "Lost at site", proposedAmount: 4000, recoveryNote: "Partly insured" });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.recovery).toMatchObject({ status: "PENDING", proposedAmount: 4000 });
    expect(await db.asset.findUniqueOrThrow({ where: { id: ids.drill } })).toMatchObject({ status: "LOST", isAssigned: false });
    expect((await db.assetAssignment.findUniqueOrThrow({ where: { id: ids.drillIssue } })).conditionAtReturn).toBe("LOST");
    await decide(ADMIN, lost.body.recovery!.approvalRequestId, "REJECT", "Claim the insurance first");
    expect((await db.assetRecovery.findUniqueOrThrow({ where: { id: lost.body.recovery!.id } })).status).toBe("REJECTED");
    const again = await as<{ recovery: { id: string; approvalRequestId: string } }>(HR, () => proposeRecovery(req("POST", "/api/assets/recoveries", { assignmentId: ids.drillIssue, proposedAmount: 3000, note: "Insurance paid the rest" }), undefined));
    expect(again.status).toBe(201);
    ids.drillRecovery = again.body.recovery.id;
    ids.drillApproval = again.body.recovery.approvalRequestId;
    const listed = await as<{ recoveries: { id: string; status: string; lines: string[]; cap: number }[] }>(HR, () => listRecoveries(req("GET", "/api/assets/recoveries"), undefined));
    expect(listed.body.recoveries.find((r) => r.id === ids.drillRecovery)).toMatchObject({ status: "PENDING", cap: 10000 });
    expect((await as<{ recoveries: unknown[] }>(HR_B, () => listRecoveries(req("GET", "/api/assets/recoveries"), undefined))).body.recoveries).toHaveLength(0);
  });

  it("F&F lists unreturned assets and approved recoveries, deducts them and marks them recovered when paid", async () => {
    // e-old leaves today with the final month paid.
    await db.employee.update({ where: { id: "e-old" }, data: { status: "EXITED", dateOfLeaving: today } });
    const run = await db.payrollRun.create({ data: { companyId: "c", month: iso(today).slice(0, 7), status: "LOCKED", processedById: "p", approvedById: "q", approvedAt: today, paidAt: today, paymentReference: "NEFT-1" } });
    await db.payslip.create({ data: { payrollRunId: run.id, employeeId: "e-old", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 26000, totalDeductions: 0, netPay: 26000, componentsJson: { lines: [] } } });
    // An exited employee cannot be issued assets; issue before the exit instead.
    expect((await act(HR, ids.helmet, { action: "issue", employeeCode: "E-OLD", condition: "FAIR" })).status).toBe(404);
    await db.employee.update({ where: { id: "e-old" }, data: { status: "ACTIVE" } });
    ids.helmetOldIssue = (await act(HR, ids.helmet, { action: "issue", employeeCode: "E-OLD", condition: "FAIR" })).body.assignmentId!;
    await db.employee.update({ where: { id: "e-old" }, data: { status: "EXITED" } });

    let p = await look(HR, "E-OLD");
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const gratuity = p.body.amount;
    expect(p.body.computed.assets).toMatchObject({ amount: 14400, unreturned: [expect.objectContaining({ assignmentId: ids.helmetOldIssue, name: "Helmet" })], pending: [expect.objectContaining({ id: ids.drillRecovery, proposedAmount: 3000 })] });
    const form = { action: "prepare", code: "E-OLD", receiver: "E-HR", pendingWork: "None", assets: "See asset register", access: "Revoked", clearance: "HR-1", arrears: 0, leave: 0, overtime: 0, bonus: 0, gratuity, other: 0, notice: 0, deductions: 0, gratuityBasis: "Payment of Gratuity Act" };
    // Unreturned asset: clearance is refused (existing rule).
    expect((await exit(HR, form)).body.error).toMatch(/Return assigned assets/);
    expect((await act(HR, ids.helmet, { action: "return", condition: "FAIR" })).status).toBe(200);
    // A recovery still awaiting approval must be decided first.
    expect((await exit(HR, form)).body.error).toMatch(/asset recovery approval\(s\) still pending/);
    await decide(ADMIN, ids.drillApproval, "APPROVE");

    p = await look(HR, "E-OLD");
    const a = p.body.computed.assets;
    expect(a).toMatchObject({ amount: 17400, unreturned: [], pending: [] });
    expect(a.recoveries.map((r) => r.amount).sort((x, y) => x - y)).toEqual([3000, 14400]);
    // proposedNet deducts the approved recoveries.
    expect(p.body.computed.proposedNet).toBe(Math.round((gratuity - 17400) * 100) / 100);

    // Never more than approved; a lower figure needs a reason.
    expect((await exit(HR, { ...form, assetRecovery: 20000 })).body.error).toMatch(/cannot exceed the approved recoveries \(INR 17400\.00\)/);
    expect((await exit(HR, { ...form, assetRecovery: 10000 })).body.error).toMatch(/reason for changing the approved asset recovery/);
    expect(await db.exitCase.count()).toBe(0);
    const prepared = await exit(HR, form); // omitted = the approved total
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    const row = await db.exitCase.findFirstOrThrow({ where: { employeeId: "e-old" } });
    expect(Number(row.net)).toBe(Math.round((gratuity - 17400) * 100) / 100);
    expect(row.breakdown).toMatchObject({ assetRecovery: 17400, assetRecoveryApproved: 17400 });
    expect(String((row.breakdown as { assetRecoveryItems: string }).assetRecoveryItems)).toMatch(/LT-1: INR 14400\.00/);
    expect(await db.assetRecovery.count({ where: { exitCaseId: row.id, status: "APPROVED" } })).toBe(2);
    // Linked recoveries cannot be waived while the settlement is open.
    expect((await recAct(HR, ids.drillRecovery, { action: "waive", reason: "Goodwill" })).status).toBe(409);

    // Rejection releases them; a new settlement picks them up again.
    expect((await exit(ADMIN, { action: "review", id: row.id, approve: false, note: "Recheck gratuity" })).status).toBe(200);
    expect(await db.assetRecovery.count({ where: { employeeId: "e-old", status: "APPROVED", exitCaseId: null } })).toBe(2);
    const second = await exit(HR, { ...form, assetRecovery: 14400, reasons: { assetRecovery: "Drill recovered from the contractor directly" } });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const row2 = await db.exitCase.findFirstOrThrow({ where: { employeeId: "e-old", status: "PENDING" } });
    expect(row2.breakdown).toMatchObject({ assetRecovery: 14400, assetRecoveryApproved: 17400, overrideReasons: { assetRecovery: "Drill recovered from the contractor directly" } });
    expect(Number(row2.net)).toBe(Math.round((gratuity - 14400) * 100) / 100);

    expect((await exit(ADMIN, { action: "review", id: row2.id, approve: true, note: "Verified" })).status).toBe(200);
    const paid = await exit(ADMIN, { action: "pay", id: row2.id, reference: "NEFT-FNF", paidOn: iso(today) });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const recovered = await db.assetRecovery.findMany({ where: { employeeId: "e-old", exitCaseId: row2.id } });
    expect(recovered.map((r) => r.status)).toEqual(["RECOVERED", "RECOVERED"]);
    expect(await db.auditLog.count({ where: { action: "ASSET_RECOVERY_APPROVED" } })).toBe(3);
  });
});
