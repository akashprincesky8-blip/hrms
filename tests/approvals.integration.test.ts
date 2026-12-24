import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Real migrations (including the one-pending-per-record partial index) on a
// throwaway embedded PostgreSQL; never the developer's database.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { approvalHistory, cancelApproval, decideApproval, pendingApprovalsFor, readSteps, startApproval, type ApprovalSession } from "../src/lib/approvals";
import { registerApprovalHandler } from "../src/lib/approval-handlers";
import { GET as inbox } from "../src/app/api/approvals/route";
import { GET as detail, POST as act } from "../src/app/api/approvals/[id]/route";
import { GET as listPolicies, POST as createPolicy, PATCH as updatePolicy, DELETE as deletePolicy } from "../src/app/api/approvals/policies/route";
import { GET as listDelegations, POST as createDelegation, DELETE as deleteDelegation } from "../src/app/api/approvals/delegations/route";

const json = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const SKIP: Who = { sub: "u-skip", role: "MANAGER", employeeId: "e-skip" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const DEL: Who = { sub: "u-del", role: "MANAGER", employeeId: "e-del" };
const OTHER_ADMIN: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };

const handled = { approved: [] as string[], rejected: [] as string[], cancelled: [] as string[] };
registerApprovalHandler("TEST", {
  onApproved: async (tx, request) => { handled.approved.push(request.entityId); await tx.auditLog.create({ data: { companyId: request.companyId, action: "TEST_APPLIED", entity: "Test", entityId: request.entityId } }); },
  onRejected: (_tx, request) => { handled.rejected.push(request.entityId); },
  onCancelled: (_tx, request) => { handled.cancelled.push(request.entityId); },
  describe: (request) => `Test record ${request.entityId}`,
});

describe("approval engine (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  const start = (entityId: string, extra: Partial<Parameters<typeof startApproval>[1]> = {}) =>
    db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST", entityType: "TestRecord", entityId, title: `Test ${entityId}`, requesterUserId: "u-emp", ...extra }));
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const post = async (who: Who, id: string, body: unknown) => { actAs(who); return act(json("POST", `/api/approvals/${id}`, body), idCtx(id)); };

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-approvals-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true /* we delete the temp dir ourselves, with retries */, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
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
    const user = (id: string, role: string, companyId = "c", isActive = true) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-skip", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-del", "MANAGER"), user("u-head", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, managerId: string | null = null, companyId = "c") => ({ id, companyId, employeeCode: id, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId });
    await db.employee.create({ data: employee("e-skip", "u-skip") });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", "e-skip") });
    await db.employee.createMany({ data: [employee("e-emp", "u-emp", "e-mgr"), employee("e-hr", "u-hr"), employee("e-del", "u-del", "e-mgr"), employee("e-head", "u-head"), employee("e-lonely", null)] });

    await db.approvalPolicy.create({
      data: { companyId: "c", module: "TEST", name: "Three levels", priority: 10, steps: { create: [{ level: 1, approverType: "REPORTING_MANAGER", slaHours: 24 }, { level: 2, approverType: "SKIP_LEVEL_MANAGER" }, { level: 3, approverType: "ROLE", role: "HR" }] } },
    });
  }, 180_000);

  beforeEach(() => { actAs(ADMIN); });

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("manages policies (ADMIN only, catalogue modules, validated steps) and matches them by amount", async () => {
    actAs(EMP);
    expect((await listPolicies(json("GET", "/api/approvals/policies"), undefined)).status).toBe(403);
    actAs(ADMIN);
    const base = { module: "INCREMENT", name: "Small increments", priority: 10, maxAmount: 100000, steps: [{ level: 1, approverType: "REPORTING_MANAGER" }] };
    expect((await createPolicy(json("POST", "/api/approvals/policies", { ...base, module: "TEST" }), undefined)).status).toBe(400);
    expect((await createPolicy(json("POST", "/api/approvals/policies", { ...base, steps: [{ level: 1, approverType: "ROLE" }] }), undefined)).status).toBe(400);
    expect((await createPolicy(json("POST", "/api/approvals/policies", { ...base, steps: [{ level: 1, approverType: "REPORTING_MANAGER" }, { level: 3, approverType: "ROLE", role: "HR" }] }), undefined)).status).toBe(400);
    const foreignUser = await createPolicy(json("POST", "/api/approvals/policies", { ...base, steps: [{ level: 1, approverType: "USER", userId: "u2-admin" }] }), undefined);
    expect(foreignUser.status).toBe(400);
    expect((await createPolicy(json("POST", "/api/approvals/policies", { ...base, minAmount: 10, maxAmount: 5 }), undefined)).status).toBe(400);

    const small = await createPolicy(json("POST", "/api/approvals/policies", base), undefined);
    expect(small.status).toBe(201);
    const large = await createPolicy(json("POST", "/api/approvals/policies", { module: "INCREMENT", name: "Large increments", priority: 20, minAmount: 100000.01, steps: [{ level: 1, approverType: "REPORTING_MANAGER" }, { level: 2, approverType: "USER", userId: "u-head", slaHours: 48 }] }), undefined);
    expect(large.status).toBe(201);
    const smallId = (await small.json()).policy.id as string;
    const largeId = (await large.json()).policy.id as string;

    const low = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "INCREMENT", entityType: "Increment", entityId: "inc-low", title: "Increment", requesterUserId: "u-hr", subjectEmployeeId: "e-emp", amount: 50000 }));
    const high = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "INCREMENT", entityType: "Increment", entityId: "inc-high", title: "Increment", requesterUserId: "u-hr", subjectEmployeeId: "e-emp", amount: 500000 }));
    expect(low.status).toBe("PENDING");
    const lowRow = await db.approvalRequest.findUniqueOrThrow({ where: { id: low.id } });
    const highRow = await db.approvalRequest.findUniqueOrThrow({ where: { id: high.id } });
    expect(lowRow.policyId).toBe(smallId);
    expect(highRow.policyId).toBe(largeId);
    expect(readSteps(highRow.stepsJson).map((s) => s.userIds)).toEqual([["u-mgr"], ["u-head"]]);
    expect(readSteps(lowRow.stepsJson)[0].userIds).toEqual(["u-mgr"]);

    // In use: delete is refused, deactivation works.
    expect((await deletePolicy(json("DELETE", `/api/approvals/policies?id=${largeId}`), undefined)).status).toBe(409);
    const off = await updatePolicy(json("PATCH", "/api/approvals/policies", { id: largeId, isActive: false }), undefined);
    expect(off.status).toBe(200);
    expect((await off.json()).policy.isActive).toBe(false);
    const listed = await (await listPolicies(json("GET", "/api/approvals/policies"), undefined)).json();
    expect(listed.policies.find((p: { id: string }) => p.id === largeId).pendingCount).toBe(1);
    // An unused policy can be deleted.
    await db.$transaction((tx) => cancelApproval(tx, { requestId: low.id, session: sessionOf(HR), reason: "Withdrawn" }));
    expect((await deletePolicy(json("DELETE", `/api/approvals/policies?id=${smallId}`), undefined)).status).toBe(200);
  });

  it("walks a multi-level chain, notifying each level, and finishes with the handler", async () => {
    const { id } = await start("multi");
    const notified = await db.notification.findMany({ where: { link: `/approvals?id=${id}` } });
    expect(notified.map((n) => n.userId)).toEqual(["u-mgr"]);
    expect(notified[0].type).toBe("APPROVAL");
    const row = await db.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(row.dueAt).not.toBeNull();

    // A later level cannot jump the queue.
    expect((await post(SKIP, id, { action: "approve" })).status).toBe(403);
    expect((await post(MGR, id, { action: "approve", comment: "ok" })).status).toBe(200);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id } })).currentLevel).toBe(2);
    expect((await post(SKIP, id, { action: "approve" })).status).toBe(200);
    expect(handled.approved).not.toContain("multi");
    const last = await post(HR, id, { action: "approve" });
    expect(last.status).toBe(200);
    expect((await last.json()).status).toBe("APPROVED");
    expect(handled.approved.filter((e) => e === "multi")).toHaveLength(1);
    expect(await db.auditLog.count({ where: { action: "TEST_APPLIED", entityId: "multi" } })).toBe(1);
    expect(await db.notification.count({ where: { userId: "u-emp", link: `/approvals?id=${id}` } })).toBe(1);
    expect((await post(HR, id, { action: "approve" })).status).toBe(409);

    actAs(EMP);
    const view = await (await detail(json("GET", `/api/approvals/${id}`), idCtx(id))).json();
    expect(view.request.actions.map((a: { decision: string }) => a.decision)).toEqual(["APPROVED", "APPROVED", "APPROVED"]);
    expect(view.request.steps).toHaveLength(3);
    const history = await approvalHistory("c", "TestRecord", "multi");
    expect(history).toHaveLength(1);
    expect(history[0].actions).toHaveLength(3);
  });

  it("requires a comment to reject and runs onRejected", async () => {
    const { id } = await start("reject");
    expect((await post(MGR, id, { action: "reject" })).status).toBe(400);
    expect((await post(MGR, id, { action: "reject", comment: "   " })).status).toBe(400);
    await expect(decide(MGR, id, "REJECT", "")).rejects.toMatchObject({ status: 400 });
    const res = await post(MGR, id, { action: "reject", comment: "Budget not approved" });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("REJECTED");
    expect(handled.rejected).toEqual(["reject"]);
    const action = await db.approvalAction.findFirstOrThrow({ where: { requestId: id } });
    expect(action).toMatchObject({ decision: "REJECTED", comment: "Budget not approved", actorUserId: "u-mgr" });
  });

  it("never lets the requester approve their own request", async () => {
    // HR raises a default-chain request (ADMIN + HR): HR is removed from it.
    const { id } = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST_DEFAULT", entityType: "TestRecord", entityId: "self", title: "Self", requesterUserId: "u-hr" }));
    expect(readSteps((await db.approvalRequest.findUniqueOrThrow({ where: { id } })).stepsJson)[0].userIds).toEqual(["u-admin"]);
    expect((await post(HR, id, { action: "approve" })).status).toBe(403);
    // Not even through a delegation from the admin.
    await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-admin", toUserId: "u-hr", startsOn: new Date("2000-01-01"), endsOn: new Date("2999-12-31") } });
    expect((await post(HR, id, { action: "approve" })).status).toBe(403);
    actAs(HR);
    const box = await (await inbox(json("GET", "/api/approvals"), undefined)).json();
    expect(box.waiting.map((r: { id: string }) => r.id)).not.toContain(id);
    expect(box.mine.map((r: { id: string }) => r.id)).toContain(id);
    await db.approvalDelegation.deleteMany({ where: { fromUserId: "u-admin", toUserId: "u-hr" } });
  });

  it("lets a delegate decide on behalf of the approver and validates delegations", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    actAs(MGR);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-mgr", startsOn: today, endsOn: later }), undefined)).status).toBe(400);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { fromUserId: "u-skip", toUserId: "u-del", startsOn: today, endsOn: later }), undefined)).status).toBe(403);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u2-admin", startsOn: today, endsOn: later }), undefined)).status).toBe(400);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-del", module: "NOPE", startsOn: today, endsOn: later }), undefined)).status).toBe(400);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-del", startsOn: today, endsOn: "2999-01-01" }), undefined)).status).toBe(400);
    const made = await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-del", startsOn: today, endsOn: later, reason: "On leave" }), undefined);
    expect(made.status).toBe(201);
    const delegationId = (await made.json()).delegation.id as string;
    // Overlap check (the delegate is the manager's own manager, an approver role).
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-skip", module: "OFFER", startsOn: later, endsOn: later }), undefined)).status).toBe(409);
    expect(await db.notification.count({ where: { userId: "u-del", title: "Approvals delegated to you" } })).toBe(1);

    const { id } = await start("delegated");
    // The delegate is notified alongside the approver.
    expect((await db.notification.findMany({ where: { link: `/approvals?id=${id}` } })).map((n) => n.userId).sort()).toEqual(["u-del", "u-mgr"]);
    actAs(DEL);
    const box = await (await inbox(json("GET", "/api/approvals"), undefined)).json();
    const waiting = box.waiting.find((r: { id: string }) => r.id === id);
    expect(waiting.onBehalfOf).toBe("u-mgr");
    const pending = await pendingApprovalsFor(sessionOf(DEL));
    expect(pending.map((r) => r.id)).toContain(id);
    const view = await (await detail(json("GET", `/api/approvals/${id}`), idCtx(id))).json();
    expect(view.canDecide).toBe(true);
    expect(view.onBehalfOf).toBe("u-mgr");
    expect((await post(DEL, id, { action: "approve" })).status).toBe(200);
    expect(await db.approvalAction.findFirstOrThrow({ where: { requestId: id } })).toMatchObject({ actorUserId: "u-del", onBehalfOf: "u-mgr", level: 1 });

    actAs(DEL);
    const listed = await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json();
    expect(listed.delegations.map((d: { id: string }) => d.id)).toContain(delegationId);
    expect((await deleteDelegation(json("DELETE", `/api/approvals/delegations?id=${delegationId}`), undefined)).status).toBe(403);
    actAs(MGR);
    expect((await deleteDelegation(json("DELETE", `/api/approvals/delegations?id=${delegationId}`), undefined)).status).toBe(200);
    // Without the delegation the delegate can no longer decide level 2.
    expect((await post(DEL, id, { action: "approve" })).status).toBe(403);
  });

  it("allows only one pending approval per record", async () => {
    const first = await start("single");
    await expect(start("single")).rejects.toMatchObject({ status: 409 });
    // The database index holds even if the application check is bypassed.
    const row = await db.approvalRequest.findUniqueOrThrow({ where: { id: first.id } });
    await expect(db.approvalRequest.create({ data: { companyId: "c", module: "TEST", entityType: row.entityType, entityId: row.entityId, title: "dup", stepsJson: [] } })).rejects.toMatchObject({ code: "P2002" });
    expect((await post(EMP, first.id, { action: "cancel" })).status).toBe(400);
    expect((await post(MGR, first.id, { action: "cancel", reason: "not mine" })).status).toBe(403);
    expect((await post(EMP, first.id, { action: "cancel", reason: "Raised by mistake" })).status).toBe(200);
    expect(handled.cancelled).toContain("single");
    expect((await post(EMP, first.id, { action: "cancel", reason: "again" })).status).toBe(409);
    const second = await start("single");
    expect(second.id).not.toBe(first.id);
  });

  it("uses the default ADMIN + HR step without a policy, and falls back to admins when nobody resolves", async () => {
    const { id } = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST_DEFAULT", entityType: "TestRecord", entityId: "default", title: "Default", requesterUserId: "u-emp" }));
    const row = await db.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(row.policyId).toBeNull();
    const [step] = readSteps(row.stepsJson);
    expect(step).toMatchObject({ level: 1, approverType: "ROLE", roles: ["ADMIN", "HR"] });
    expect([...step.userIds].sort()).toEqual(["u-admin", "u-hr"]);

    // Subject without a manager on a manager-only chain: administrators decide.
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_MANAGER", name: "Manager", steps: { create: [{ level: 1, approverType: "REPORTING_MANAGER" }] } } });
    const fallback = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST_MANAGER", entityType: "TestRecord", entityId: "fallback", title: "Fallback", requesterUserId: "u-hr", subjectEmployeeId: "e-lonely" }));
    const steps = readSteps((await db.approvalRequest.findUniqueOrThrow({ where: { id: fallback.id } })).stepsJson);
    expect(steps[0].skipped).toBe(true);
    expect(steps[1]).toMatchObject({ level: 2, fallback: "ADMIN", userIds: ["u-admin"] });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: fallback.id } })).currentLevel).toBe(2);
    // Nobody left besides the requester: refused, never auto-approved.
    await expect(db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST_MANAGER", entityType: "TestRecord", entityId: "nobody", title: "Nobody", requesterUserId: "u-admin", subjectEmployeeId: "e-lonely" }))).rejects.toMatchObject({ status: 409 });
  });

  it("keeps companies apart", async () => {
    const { id } = await start("isolated");
    actAs(OTHER_ADMIN);
    expect((await detail(json("GET", `/api/approvals/${id}`), idCtx(id))).status).toBe(404);
    expect((await post(OTHER_ADMIN, id, { action: "approve" })).status).toBe(404);
    expect((await post(OTHER_ADMIN, id, { action: "cancel", reason: "x" })).status).toBe(404);
    expect(await pendingApprovalsFor(sessionOf(OTHER_ADMIN))).toEqual([]);
    const policies = await (await listPolicies(json("GET", "/api/approvals/policies"), undefined)).json();
    expect(policies.policies).toEqual([]);
    expect(policies.users.map((u: { id: string }) => u.id)).toEqual(["u2-admin"]);
    const theirs = await db.approvalPolicy.findFirstOrThrow({ where: { companyId: "c" } });
    expect((await updatePolicy(json("PATCH", "/api/approvals/policies", { id: theirs.id, isActive: false }), undefined)).status).toBe(404);
    expect((await deletePolicy(json("DELETE", `/api/approvals/policies?id=${theirs.id}`), undefined)).status).toBe(404);
    await expect(db.$transaction((tx) => startApproval(tx, { companyId: "c2", module: "TEST", entityType: "TestRecord", entityId: "x", title: "x", requesterUserId: "u-emp" }))).rejects.toMatchObject({ status: 404 });
    // An unrelated user of the right company cannot read it either.
    actAs({ sub: "u-head", role: "EMPLOYEE", employeeId: "e-head" });
    expect((await detail(json("GET", `/api/approvals/${id}`), idCtx(id))).status).toBe(404);
  });

  it("runs the handler once when two approvers decide at the same moment", async () => {
    const { id } = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "TEST", entityType: "TestRecord", entityId: "race", title: "Race", requesterUserId: "u-emp", subjectEmployeeId: "e-emp" }));
    // Collapse to the final level so two people can both decide it.
    await db.approvalRequest.update({ where: { id }, data: { currentLevel: 3, stepsJson: [{ level: 3, approverType: "ROLE", role: "ADMIN", userId: null, userIds: ["u-admin", "u-hr"], slaHours: null }] } });
    const results = await Promise.allSettled([decide(ADMIN, id, "APPROVE"), decide(HR, id, "APPROVE")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason).toMatchObject({ status: 409 });
    expect(handled.approved.filter((e) => e === "race")).toHaveLength(1);
    expect(await db.approvalAction.count({ where: { requestId: id } })).toBe(1);
  });
});
