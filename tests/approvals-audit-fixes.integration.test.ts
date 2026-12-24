import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Audit fixes for the approval engine, delegations, shift swaps, exit
 * cleanup and separation permissions (audit-workforce M6 M7 M8 M9 M13 L7 G4
 * G5, delegation directory leak, separation scope). Real migrations on a
 * throwaway embedded PostgreSQL; auth mocked at the session boundary.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { cancelApproval, decideApproval, pendingApprovalsFor, readSteps, startApproval, type ApprovalSession } from "../src/lib/approvals";
import { registerApprovalHandler } from "../src/lib/approval-handlers";
import { SWAP_ENTITY } from "../src/lib/handlers/shift-swap";
import "../src/lib/handlers/separation";
import { expireShiftSwaps } from "../src/lib/jobs/shift-swap-expiry";
import { getJob } from "../src/lib/scheduler";
import { GET as detail, POST as act } from "../src/app/api/approvals/[id]/route";
import { GET as listPolicies, POST as createPolicy } from "../src/app/api/approvals/policies/route";
import { GET as listDelegations, POST as createDelegation } from "../src/app/api/approvals/delegations/route";
import { GET as listSeparations, POST as createSeparation } from "../src/app/api/separations/route";
import { GET as getSeparation, PATCH as actOnSeparation } from "../src/app/api/separations/[id]/route";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const json = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const iso = (d: Date) => d.toISOString().slice(0, 10);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const ADMIN2: Who = { sub: "u-admin2", role: "ADMIN", employeeId: "e-admin2" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR2: Who = { sub: "u-hr2", role: "HR", employeeId: "e-hr2" }; // limited to plant L1
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const PEER: Who = { sub: "u-peer", role: "MANAGER", employeeId: "e-peer" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };

const handled: string[] = [];
for (const moduleKey of ["TEST_TWO", "TEST_DELEG", "TEST_ONE", "TEST_SELF", "TEST_LEAVER", "TEST_X"]) {
  registerApprovalHandler(moduleKey, { onApproved: (_tx, request) => { handled.push(`${moduleKey}:${request.entityId}`); } });
}

describe("approval engine, delegations, swaps and exits: audit fixes (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");

  const start = (module: string, entityId: string, extra: Partial<Parameters<typeof startApproval>[1]> = {}) =>
    db.$transaction((tx) => startApproval(tx, { companyId: "c", module, entityType: "TestRecord", entityId, title: `Test ${entityId}`, requesterUserId: "u-emp", ...extra }));
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT" = "APPROVE", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const post = async (who: Who, id: string, body: unknown) => { actAs(who); return act(json("POST", `/api/approvals/${id}`, body), idCtx(id)); };
  const view = async (who: Who, id: string) => { actAs(who); return (await detail(json("GET", `/api/approvals/${id}`), idCtx(id))).json(); };
  const override = (role: string, permission: string, scope: string) => db.rolePermission.create({ data: { companyId: "c", role: role as never, permission, scope: scope as never } });
  const dropOverrides = () => db.rolePermission.deleteMany({ where: { companyId: "c" } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-approval-fixes-test-"));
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
    await db.location.createMany({ data: [{ id: "L1", companyId: "c", name: "Plant 1" }, { id: "L2", companyId: "c", name: "Plant 2" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [
      user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-hr2", "HR"), user("u-boss", "MANAGER"), user("u-mgr", "MANAGER"),
      user("u-rep", "MANAGER"), user("u-peer", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u-leave", "MANAGER"), user("u2-admin", "ADMIN", "c2"),
    ] });
    await db.userPlantAccess.create({ data: { userId: "u-hr2", locationId: "L1" } });
    const employee = (id: string, userId: string | null, locationId: string | null, managerId: string | null = null) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, locationId, managerId, noticePeriodDays: 30 });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin", "L1"), employee("e-admin2", "u-admin2", "L1"), employee("e-hr", "u-hr", "L1"), employee("e-hr2", "u-hr2", "L1"), employee("e-boss", "u-boss", "L1"), employee("e-peer", "u-peer", "L2")] });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", "L1", "e-boss") });
    await db.employee.createMany({ data: [employee("e-rep", "u-rep", "L1", "e-mgr"), employee("e-emp", "u-emp", "L1", "e-mgr"), employee("e-emp2", "u-emp2", "L2"), employee("e-leave", "u-leave", "L1")] });
    await db.shiftType.createMany({ data: [
      { id: "A", companyId: "c", name: "Morning", code: "A", startTime: "06:00", endTime: "14:00", workingDays: 7 },
      { id: "B", companyId: "c", name: "Evening", code: "B", startTime: "14:00", endTime: "22:00", workingDays: 7 },
    ] });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_TWO", name: "HR then HR user", steps: { create: [{ level: 1, approverType: "ROLE", role: "HR" }, { level: 2, approverType: "USER", userId: "u-hr" }] } } });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_DELEG", name: "HR2 then HR", steps: { create: [{ level: 1, approverType: "USER", userId: "u-hr2" }, { level: 2, approverType: "ROLE", role: "HR" }] } } });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_ONE", name: "Boss", steps: { create: [{ level: 1, approverType: "USER", userId: "u-boss" }] } } });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_LEAVER", name: "Leaver", steps: { create: [{ level: 1, approverType: "USER", userId: "u-leave" }] } } });
  }, 180_000);

  beforeEach(() => actAs(ADMIN));

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("M6: nobody approves two levels, directly or on someone's behalf; the stuck level falls to an administrator", async () => {
    const { id } = await start("TEST_TWO", "two");
    expect((await decide(HR, id)).currentLevel).toBe(2);
    await expect(decide(HR, id)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/earlier level/) });
    expect((await pendingApprovalsFor(sessionOf(HR))).map((r) => r.id)).not.toContain(id);
    // Level 2 has nobody left who may decide it: an administrator stands in.
    const pending = (await pendingApprovalsFor(sessionOf(ADMIN))).find((r) => r.id === id);
    expect(pending?.fallback).toBe("ADMIN");
    const seen = await view(ADMIN, id);
    expect(seen).toMatchObject({ canDecide: true, fallback: "ADMIN" });
    expect(await db.notification.count({ where: { link: `/approvals?id=${id}`, userId: { in: ["u-admin", "u-admin2"] } } })).toBe(2);
    expect((await post(ADMIN, id, { action: "approve" })).status).toBe(200);
    expect(handled).toContain("TEST_TWO:two");
    const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: id, action: "APPROVAL_APPROVED" } });
    expect(audit.metaJson).toMatchObject({ fallback: "ADMIN" });

    // Through a delegation: the delegate acted for u-hr2 at level 1, so neither of them decides level 2.
    await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-hr2", toUserId: "u-hr", startsOn: addCalendarDays(today, -1), endsOn: addCalendarDays(today, 5) } });
    const deleg = await start("TEST_DELEG", "deleg");
    expect((await decide(HR, deleg.id)).currentLevel).toBe(2);
    expect(await db.approvalAction.findFirstOrThrow({ where: { requestId: deleg.id } })).toMatchObject({ actorUserId: "u-hr", onBehalfOf: "u-hr2" });
    await expect(decide(HR, deleg.id)).rejects.toMatchObject({ status: 403 });
    await expect(decide(HR2, deleg.id)).rejects.toMatchObject({ status: 403 });
    await decide(ADMIN2, deleg.id);
    expect(handled).toContain("TEST_DELEG:deleg");
    await db.approvalDelegation.deleteMany({});
  });

  it("M7: an administrator cannot cancel a request about themself that someone else raised", async () => {
    const { id } = await start("TEST_SELF", "self", { requesterUserId: "u-hr", subjectEmployeeId: "e-admin" });
    expect((await view(ADMIN, id)).canCancel).toBe(false);
    expect((await post(ADMIN, id, { action: "cancel", reason: "Not needed" })).status).toBe(403);
    expect((await view(ADMIN2, id)).canCancel).toBe(true);
    expect((await post(ADMIN2, id, { action: "cancel", reason: "Raised by mistake" })).status).toBe(200);
    // The requester can still withdraw their own request about anyone.
    const own = await start("TEST_SELF", "self2", { requesterUserId: "u-admin", subjectEmployeeId: "e-admin" });
    await expect(db.$transaction((tx) => cancelApproval(tx, { requestId: own.id, session: sessionOf(ADMIN), reason: "Withdrawn" }))).resolves.toMatchObject({ status: "CANCELLED" });
  });

  it("M13: when the only approver is deactivated an administrator may decide; others still may not", async () => {
    const { id } = await start("TEST_ONE", "orphan");
    expect((await view(ADMIN, id)).canDecide).toBe(false);
    expect((await post(ADMIN, id, { action: "approve" })).status).toBe(403);
    await db.user.update({ where: { id: "u-boss" }, data: { isActive: false } });
    try {
      expect((await post(HR, id, { action: "approve" })).status).toBe(403);
      expect((await pendingApprovalsFor(sessionOf(ADMIN))).find((r) => r.id === id)?.fallback).toBe("ADMIN");
      expect((await pendingApprovalsFor(sessionOf(HR))).map((r) => r.id)).not.toContain(id);
      expect((await post(ADMIN, id, { action: "approve", comment: "Approver has left" })).status).toBe(200);
    } finally {
      await db.user.update({ where: { id: "u-boss" }, data: { isActive: true } });
    }
  });

  it("M8 + directory leak: delegates are approvers within my scope; the permission is enforced", async () => {
    const later = iso(addCalendarDays(today, 10));
    const ids = (body: { users: { id: string }[] }) => body.users.map((u) => u.id).sort();

    actAs(EMP);
    const empView = await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json();
    expect(empView.viewer.canDelegate).toBe(false);
    expect(empView.users).toEqual([]);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-mgr", startsOn: iso(today), endsOn: later }), undefined)).status).toBe(403);

    // A manager sees their team's approvers and their own manager: no plain employees, nobody outside.
    actAs(MGR);
    const mgrView = await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json();
    expect(ids(mgrView)).toEqual(["u-boss", "u-rep"]);
    expect(mgrView.fromUsers).toEqual([]);
    expect(mgrView.modules.map((m: { value: string }) => m.value)).not.toContain("FULL_AND_FINAL");
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-emp", startsOn: iso(today), endsOn: later }), undefined)).status).toBe(400);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-peer", startsOn: iso(today), endsOn: later }), undefined)).status).toBe(400);
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-boss", startsOn: iso(today), endsOn: later }), undefined)).status).toBe(201);

    // Plant-limited HR: approvers at their plant only. Unrestricted HR: the company's approvers.
    actAs(HR2);
    const plantView = await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json();
    expect(ids(plantView)).not.toContain("u-peer");
    expect(ids(plantView)).toContain("u-mgr");
    expect(ids(plantView)).not.toContain("u-emp");
    actAs(HR);
    expect(ids(await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json())).toContain("u-peer");

    // Administrators pick whose approvals; the delegate still has to be an approver role.
    actAs(ADMIN);
    const adminView = await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json();
    expect(adminView.viewer.manageAll).toBe(true);
    expect(adminView.fromUsers.map((u: { id: string }) => u.id)).toContain("u-emp");
    expect(ids(adminView)).not.toContain("u-emp");
    expect((await createDelegation(json("POST", "/api/approvals/delegations", { fromUserId: "u-peer", toUserId: "u-emp", startsOn: iso(today), endsOn: later }), undefined)).status).toBe(400);

    // The permission is honoured: a company can switch delegation off for managers.
    await override("MANAGER", "approvals.delegate", "NONE");
    try {
      actAs(MGR);
      expect((await (await listDelegations(json("GET", "/api/approvals/delegations"), undefined)).json()).viewer.canDelegate).toBe(false);
      expect((await createDelegation(json("POST", "/api/approvals/delegations", { toUserId: "u-rep", module: "OFFER", startsOn: later, endsOn: later }), undefined)).status).toBe(403);
    } finally { await dropOverrides(); }

    // An old delegation to a plain employee is ignored when deciding.
    await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-peer", toUserId: "u-emp2", startsOn: addCalendarDays(today, -1), endsOn: addCalendarDays(today, 5) } });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "TEST_X", name: "Peer", steps: { create: [{ level: 1, approverType: "USER", userId: "u-peer" }] } } });
    const { id } = await start("TEST_X", "old-deleg", { requesterUserId: "u-admin" });
    await expect(decide({ sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" }, id)).rejects.toMatchObject({ status: 403 });
    expect(await pendingApprovalsFor(sessionOf({ sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" }))).toEqual([]);
    await decide(PEER, id);
    await db.approvalDelegation.deleteMany({});
  });

  it("L7: modules nothing submits are not offered for policies", async () => {
    const body = await (await listPolicies(json("GET", "/api/approvals/policies"), undefined)).json();
    const modules = body.modules.map((m: { value: string }) => m.value);
    for (const hidden of ["STATUTORY_RULE_PUBLISH", "FULL_AND_FINAL", "ATTENDANCE_CORRECTION", "REQUISITION_HIRE"]) expect(modules).not.toContain(hidden);
    expect(modules).toContain("SEPARATION");
    const refused = await createPolicy(json("POST", "/api/approvals/policies", { module: "FULL_AND_FINAL", name: "FnF", steps: [{ level: 1, approverType: "ROLE", role: "HR" }] }), undefined);
    expect(refused.status).toBe(400);
    // A policy stored earlier for such a module stays visible so it can be switched off.
    await db.approvalPolicy.create({ data: { companyId: "c", module: "FULL_AND_FINAL", name: "Old", steps: { create: [{ level: 1, approverType: "ROLE", role: "HR" }] } } });
    const again = await (await listPolicies(json("GET", "/api/approvals/policies"), undefined)).json();
    expect(again.modules.map((m: { value: string }) => m.value)).toContain("FULL_AND_FINAL");
  });

  it("M9: the swap colleague is left out of the chain, and a swap cannot be approved on or after its date", async () => {
    // Explicit parties are removed like the requester.
    const explicit = await start("TEST_X", "parties", { requesterUserId: "u-admin", excludeUserIds: ["u-peer"] });
    const chain = readSteps((await db.approvalRequest.findUniqueOrThrow({ where: { id: explicit.id } })).stepsJson);
    expect(chain[0]).toMatchObject({ skipped: true, userIds: [], excludedUserIds: ["u-peer"] });
    expect(chain[1]).toMatchObject({ fallback: "ADMIN", userIds: ["u-admin2"] });
    await expect(decide(PEER, explicit.id)).rejects.toMatchObject({ status: 403 });

    const swap = await db.shiftSwapRequest.create({ data: { companyId: "c", requesterId: "e-emp", targetId: "e-hr", date: addCalendarDays(today, 5), fromShiftTypeId: "A", toShiftTypeId: "B", reason: "x" } });
    const { id } = await db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "SHIFT_SWAP", entityType: SWAP_ENTITY, entityId: swap.id, title: "Swap", requesterUserId: "u-emp", subjectEmployeeId: "e-emp" }));
    await db.shiftSwapRequest.update({ where: { id: swap.id }, data: { approvalRequestId: id } });
    const [step] = readSteps((await db.approvalRequest.findUniqueOrThrow({ where: { id } })).stepsJson);
    expect(step.userIds).not.toContain("u-hr");
    expect(step.excludedUserIds).toContain("u-hr");
    await expect(decide(HR, id)).rejects.toThrow(/cannot approve/);
    expect((await pendingApprovalsFor(sessionOf(HR))).map((r) => r.id)).not.toContain(id);

    await db.shiftSwapRequest.update({ where: { id: swap.id }, data: { date: today } });
    await expect(decide(ADMIN, id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/date has arrived/) });
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id } })).status).toBe("PENDING");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } })).status).toBe("PENDING");
  });

  it("G4: the shift-swap-expiry job cancels swaps still pending on or after their date", async () => {
    expect(getJob("shift-swap-expiry")?.perCompany).toBe(true);
    const old = await db.shiftSwapRequest.create({ data: { companyId: "c", requesterId: "e-emp", targetId: "e-rep", date: addCalendarDays(today, -1), fromShiftTypeId: "A", toShiftTypeId: "B" } });
    const future = await db.shiftSwapRequest.create({ data: { companyId: "c", requesterId: "e-emp", targetId: "e-rep", date: addCalendarDays(today, 3), fromShiftTypeId: "A", toShiftTypeId: "B" } });
    const withApproval = await db.shiftSwapRequest.findFirstOrThrow({ where: { companyId: "c", status: "PENDING", approvalRequestId: { not: null } } });

    const first = await expireShiftSwaps(db, "c");
    expect(first).toMatchObject({ due: 2, expired: 2, approvalsCancelled: 1 });
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: old.id } })).status).toBe("CANCELLED");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: withApproval.id } })).status).toBe("CANCELLED");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: future.id } })).status).toBe("PENDING");
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: withApproval.approvalRequestId! }, include: { actions: true } });
    expect(approval.status).toBe("CANCELLED");
    expect(approval.actions.at(-1)).toMatchObject({ decision: "CANCELLED", actorUserId: "SYSTEM" });
    expect(await db.auditLog.count({ where: { action: "SHIFT_SWAP_EXPIRED" } })).toBe(2);
    expect(await db.notification.count({ where: { userId: "u-rep", title: "Shift swap request expired" } })).toBe(1);
    // Idempotent; the date is the company's own (a later `now` expires the future one too).
    expect(await expireShiftSwaps(db, "c")).toMatchObject({ due: 0, expired: 0 });
    expect(await expireShiftSwaps(db, "c", addCalendarDays(new Date(), 4))).toMatchObject({ expired: 1 });
  });

  it("G5: relieving an employee cancels future leave, swaps and delegations, ends rotations and reports stuck approvals", async () => {
    await db.leaveType.create({ data: { id: "lt", companyId: "c", name: "Casual", code: "CL" } });
    const approvedOn = addCalendarDays(today, 2);
    const pendingOn = addCalendarDays(today, 3);
    const balance = async (year: number) => db.leaveBalance.upsert({ where: { employeeId_leaveTypeId_year: { employeeId: "e-leave", leaveTypeId: "lt", year } }, create: { employeeId: "e-leave", leaveTypeId: "lt", year, entitled: 10 }, update: {} });
    await balance(approvedOn.getUTCFullYear()); await balance(pendingOn.getUTCFullYear()); await balance(today.getUTCFullYear());
    const approved = await db.leaveRequest.create({ data: { employeeId: "e-leave", leaveTypeId: "lt", startDate: approvedOn, endDate: approvedOn, days: 1, reason: "Trip", status: "APPROVED" } });
    await db.leaveBalance.update({ where: { employeeId_leaveTypeId_year: { employeeId: "e-leave", leaveTypeId: "lt", year: approvedOn.getUTCFullYear() } }, data: { used: { increment: 1 } } });
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-leave", date: approvedOn, status: "ON_LEAVE", notes: "Approved Casual: Trip" } });
    const pending = await db.leaveRequest.create({ data: { employeeId: "e-leave", leaveTypeId: "lt", startDate: pendingOn, endDate: pendingOn, days: 1, reason: "Later", status: "PENDING" } });
    await db.leaveBalance.update({ where: { employeeId_leaveTypeId_year: { employeeId: "e-leave", leaveTypeId: "lt", year: pendingOn.getUTCFullYear() } }, data: { pending: { increment: 1 } } });
    const across = await db.leaveRequest.create({ data: { employeeId: "e-leave", leaveTypeId: "lt", startDate: addCalendarDays(today, -1), endDate: addCalendarDays(today, 1), days: 3, reason: "Across", status: "APPROVED" } });

    const swap = await db.shiftSwapRequest.create({ data: { companyId: "c", requesterId: "e-leave", targetId: "e-emp", date: addCalendarDays(today, 4), fromShiftTypeId: "A", toShiftTypeId: "B" } });
    const rotation = await db.shiftRotation.create({ data: { companyId: "c", name: "AB", patternJson: [{ shiftTypeId: "A", days: 1 }, { shiftTypeId: "B", days: 1 }], cycleDays: 2 } });
    const running = await db.rotationAssignment.create({ data: { rotationId: rotation.id, employeeId: "e-leave", startDate: addCalendarDays(today, -30) } });
    await db.rotationAssignment.create({ data: { rotationId: rotation.id, employeeId: "e-leave", startDate: addCalendarDays(today, 5) } });
    const given = await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-leave", toUserId: "u-hr", startsOn: addCalendarDays(today, -1), endsOn: addCalendarDays(today, 10) } });
    await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-boss", toUserId: "u-leave", startsOn: addCalendarDays(today, 3), endsOn: addCalendarDays(today, 5) } });
    const stuck = await start("TEST_LEAVER", "leaver-approves");
    const asset = await db.asset.create({ data: { companyId: "c", name: "Laptop", category: "IT", isAssigned: true, status: "ASSIGNED" } });
    await db.assetAssignment.create({ data: { assetId: asset.id, employeeId: "e-leave" } });
    const separation = await db.separation.create({ data: { companyId: "c", employeeId: "e-leave", type: "RESIGNATION", stage: "NOTICE", reason: "Leaving", requestedOn: addCalendarDays(today, -30), noticeDays: 30, noticeStart: addCalendarDays(today, -30), expectedLastDay: today, createdById: "u-leave" } });

    actAs(HR);
    const res = await actOnSeparation(json("PATCH", `/api/separations/${separation.id}`, { action: "relieve", actualLastDay: iso(today) }), idCtx(separation.id));
    expect(res.status).toBe(200);
    const { cleanup } = await res.json();
    expect(cleanup).toMatchObject({ leaveCancelled: 2, leaveStraddling: 1, swapsCancelled: 1, approvalsStuck: 1, rotationsEnded: 2, delegationsEnded: 2, assetsOutstanding: 1 });

    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: approved.id } })).status).toBe("CANCELLED");
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("CANCELLED");
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: across.id } })).status).toBe("APPROVED");
    const usedRow = await db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId: "e-leave", leaveTypeId: "lt", year: approvedOn.getUTCFullYear() } } });
    const pendingRow = await db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId: "e-leave", leaveTypeId: "lt", year: pendingOn.getUTCFullYear() } } });
    expect(Number(usedRow.used)).toBe(0);
    expect(Number(pendingRow.pending)).toBe(0);
    expect(await db.attendanceRecord.count({ where: { employeeId: "e-leave", date: approvedOn } })).toBe(0);
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } })).status).toBe("CANCELLED");
    expect(await db.notification.count({ where: { userId: "u-emp", title: "Shift swap cancelled" } })).toBe(1);
    expect(iso((await db.rotationAssignment.findUniqueOrThrow({ where: { id: running.id } })).endDate!)).toBe(iso(today));
    expect(await db.rotationAssignment.count({ where: { employeeId: "e-leave" } })).toBe(1);
    expect(iso((await db.approvalDelegation.findUniqueOrThrow({ where: { id: given.id } })).endsOn)).toBe(iso(today));
    expect(await db.approvalDelegation.count({ where: { toUserId: "u-leave" } })).toBe(0);
    expect(await db.notification.count({ where: { userId: { in: ["u-admin", "u-admin2"] }, title: { contains: "lost their approver" } } })).toBe(2);
    expect(await db.auditLog.count({ where: { action: "EMPLOYEE_EXIT_CLEANUP", entityId: "e-leave" } })).toBe(1);
    // The stuck request can now be decided by an administrator.
    expect((await view(ADMIN, stuck.id)).fallback).toBe("ADMIN");
  });

  it("separations: permissions and plant scope on lists and id lookups", async () => {
    const other = await db.separation.create({ data: { companyId: "c", employeeId: "e-emp2", type: "RESIGNATION", stage: "NOTICE", reason: "Leaving", requestedOn: today, noticeDays: 30, noticeStart: today, createdById: "u-emp2" } });
    // Plant-limited HR neither lists nor opens a case at another plant; unrestricted HR does.
    actAs(HR2);
    expect((await (await listSeparations(json("GET", "/api/separations"), undefined)).json()).separations.map((s: { id: string }) => s.id)).not.toContain(other.id);
    expect((await getSeparation(json("GET", `/api/separations/${other.id}`), idCtx(other.id))).status).toBe(404);
    expect((await actOnSeparation(json("PATCH", `/api/separations/${other.id}`, { action: "terms", noticeWaivedDays: 1 }), idCtx(other.id))).status).toBe(404);
    actAs(HR);
    expect((await getSeparation(json("GET", `/api/separations/${other.id}`), idCtx(other.id))).status).toBe(200);

    // A company override is honoured: HR may view but not relieve.
    await override("HR", "separations.relieve", "NONE");
    try {
      expect((await actOnSeparation(json("PATCH", `/api/separations/${other.id}`, { action: "relieve", actualLastDay: iso(today) }), idCtx(other.id))).status).toBe(403);
      expect((await getSeparation(json("GET", `/api/separations/${other.id}`), idCtx(other.id))).status).toBe(200);
    } finally { await dropOverrides(); }

    await override("MANAGER", "separations.view", "NONE");
    try {
      actAs(MGR);
      expect((await listSeparations(json("GET", "/api/separations"), undefined)).status).toBe(403);
    } finally { await dropOverrides(); }

    // Managers do not initiate by default; granted it, only for their own team.
    actAs(MGR);
    const initiate = (employeeId: string) => createSeparation(json("POST", "/api/separations", { action: "initiate", employeeId, type: "TERMINATION", reason: "Misconduct", noticeDays: 30 }), undefined);
    expect((await initiate("e-rep")).status).toBe(403);
    await override("MANAGER", "separations.initiate", "PLANT");
    try {
      expect((await initiate("e-peer")).status).toBe(404);
      expect((await initiate("e-rep")).status).toBe(201);
    } finally { await dropOverrides(); }
  });
});
