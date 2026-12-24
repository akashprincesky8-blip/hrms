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
 * Approval SLA job against a real embedded PostgreSQL: one reminder to the
 * current approvers (and their delegates) after dueAt, one escalation to the
 * company's ADMIN users after a further slaHours, both reset when the request
 * moves to its next level, and never any reassignment or decision.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, startApproval, type ApprovalSession } from "../src/lib/approvals";
import { registerApprovalHandler } from "../src/lib/approval-handlers";
import { runApprovalSla } from "../src/lib/jobs/approval-sla";
import { runJob } from "../src/lib/jobs";

registerApprovalHandler("SLA_TEST", { onApproved: async () => {}, describe: (request) => `Record ${request.entityId}` });

const HOUR = 3_600_000;
const session = (sub: string, role: ApprovalSession["role"], employeeId?: string): ApprovalSession => ({ sub, role, companyId: "c", employeeId });

describe("approval SLA job", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  const start = (entityId: string, extra: Partial<Parameters<typeof startApproval>[1]> = {}) =>
    db.$transaction((tx) => startApproval(tx, { companyId: "c", module: "SLA_TEST", entityType: "SlaRecord", entityId, title: `Record ${entityId}`, requesterUserId: "u-emp", ...extra }));
  const notes = (titlePrefix: string, requestId: string) =>
    db.notification.findMany({ where: { title: { startsWith: titlePrefix }, link: `/approvals?id=${requestId}` }, select: { userId: true }, orderBy: { userId: "asc" } }).then((rows) => rows.map((r) => r.userId));
  const request = (id: string) => db.approvalRequest.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-approval-sla-test-"));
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
    const user = (id: string, role: string, companyId = "c", isActive = true) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive, mustChangePassword: false });
    await db.user.createMany({ data: [
      user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-admin-off", "ADMIN", "c", false), user("u-hr", "HR"),
      user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-del", "MANAGER"), user("u2-admin", "ADMIN", "c2"),
    ] });
    const employee = (id: string, userId: string | null, managerId: string | null = null) => ({ id, companyId: "c", employeeCode: id, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId });
    await db.employee.create({ data: employee("e-mgr", "u-mgr") });
    await db.employee.createMany({ data: [employee("e-emp", "u-emp", "e-mgr"), employee("e-hr", "u-hr"), employee("e-del", "u-del"), employee("e-admin2", "u-admin2", "e-mgr")] });
    await db.approvalPolicy.create({
      data: { companyId: "c", module: "SLA_TEST", name: "Two levels", priority: 10, minAmount: 1, steps: { create: [{ level: 1, approverType: "REPORTING_MANAGER", slaHours: 24 }, { level: 2, approverType: "ROLE", role: "HR", slaHours: 10 }] } },
    });
    await db.approvalPolicy.create({ data: { companyId: "c", module: "SLA_TEST", name: "No SLA", priority: 20, steps: { create: [{ level: 1, approverType: "ROLE", role: "HR" }] } } });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("reminds the current approvers once, then escalates to ADMINs once, without reassigning", async () => {
    const { id } = await start("r1", { amount: 10 });
    const before = await request(id);
    expect(before.dueAt).not.toBeNull();
    const due = before.dueAt!.getTime();
    // Delegation of the level-1 approver, active today: the delegate is reminded too.
    const today = new Date(new Date().toISOString().slice(0, 10));
    await db.approvalDelegation.create({ data: { companyId: "c", fromUserId: "u-mgr", toUserId: "u-del", startsOn: new Date(today.getTime() - 86400000), endsOn: new Date(today.getTime() + 10 * 86400000) } });

    expect(await runApprovalSla(db, "c", new Date(due - 60_000))).toMatchObject({ overdue: 0, reminded: 0, escalated: 0 });
    expect(await notes("Approval overdue", id)).toEqual([]);

    const first = await runApprovalSla(db, "c", new Date(due + HOUR));
    expect(first).toMatchObject({ overdue: 1, reminded: 1, escalated: 0, notifications: 2 });
    expect(await notes("Approval overdue", id)).toEqual(["u-del", "u-mgr"]);
    expect((await request(id)).remindedAt).not.toBeNull();

    // Repeated runs before the escalation point send nothing more.
    expect(await runApprovalSla(db, "c", new Date(due + 2 * HOUR))).toMatchObject({ reminded: 0, escalated: 0, notifications: 0 });
    expect(await notes("Approval overdue", id)).toHaveLength(2);

    // dueAt + slaHours (24 h) later: escalate to the active ADMINs; never the requester.
    const escalation = await runApprovalSla(db, "c", new Date(due + 24 * HOUR + 60_000));
    expect(escalation).toMatchObject({ reminded: 0, escalated: 1, notifications: 2 });
    expect(await notes("Escalated", id)).toEqual(["u-admin", "u-admin2"]);
    expect(await runApprovalSla(db, "c", new Date(due + 30 * HOUR))).toMatchObject({ overdue: 0, reminded: 0, escalated: 0 });
    expect(await notes("Escalated", id)).toHaveLength(2);

    const after = await request(id);
    expect(after).toMatchObject({ status: "PENDING", currentLevel: 1, stepsJson: before.stepsJson, decidedAt: null });
    expect(after.dueAt?.getTime()).toBe(due);
    expect(after.escalatedAt).not.toBeNull();
    expect(await db.approvalAction.count({ where: { requestId: id } })).toBe(0);
    expect(await db.auditLog.count({ where: { entityId: id, action: { in: ["APPROVAL_SLA_REMINDER", "APPROVAL_SLA_ESCALATED"] } } })).toBe(2);

    // Another company's run never touches this one.
    expect(await runApprovalSla(db, "c2", new Date(due + 100 * HOUR))).toMatchObject({ overdue: 0 });
  });

  it("resets reminder and escalation when the request moves to the next level", async () => {
    const { id } = await start("r2", { amount: 10 });
    const due1 = (await request(id)).dueAt!.getTime();
    await runApprovalSla(db, "c", new Date(due1 + 25 * HOUR));
    expect(await request(id)).toMatchObject({ remindedAt: expect.any(Date), escalatedAt: expect.any(Date) });

    await db.$transaction((tx) => decideApproval(tx, { requestId: id, session: session("u-mgr", "MANAGER", "e-mgr"), decision: "APPROVE" }));
    const level2 = await request(id);
    expect(level2).toMatchObject({ currentLevel: 2, remindedAt: null, escalatedAt: null, status: "PENDING" });
    const due2 = level2.dueAt!.getTime();
    expect(due2 - Date.now()).toBeGreaterThan(9 * HOUR); // the 10-hour SLA of level 2 starts now

    const reminder = await runApprovalSla(db, "c", new Date(due2 + HOUR));
    expect(reminder).toMatchObject({ reminded: 1, escalated: 0 });
    expect(await notes("Approval overdue", id)).toEqual(["u-del", "u-hr", "u-mgr"]); // level 1 earlier, HR now
    const escalation = await runApprovalSla(db, "c", new Date(due2 + 10 * HOUR + 60_000));
    expect(escalation).toMatchObject({ reminded: 0, escalated: 1 });
    expect(await notes("Escalated", id)).toEqual(["u-admin", "u-admin", "u-admin2", "u-admin2"]);
    expect(await request(id)).toMatchObject({ currentLevel: 2, status: "PENDING" });
  });

  it("does not escalate to the requester or the subject, and ignores steps without an SLA", async () => {
    // Requested by an ADMIN about another ADMIN's record: neither is an escalation target.
    const { id } = await start("r3", { amount: 10, requesterUserId: "u-admin", subjectEmployeeId: "e-admin2" });
    const due = (await request(id)).dueAt!.getTime();
    const result = await runApprovalSla(db, "c", new Date(due + 48 * HOUR));
    expect(result).toMatchObject({ reminded: 1, escalated: 1 });
    expect(await notes("Escalated", id)).toEqual([]);
    expect((await request(id)).escalatedAt).not.toBeNull(); // recorded once even with nobody to tell

    const { id: noSla } = await start("r4"); // no amount: the policy without an SLA
    expect((await request(noSla)).dueAt).toBeNull();
    await runApprovalSla(db, "c", new Date(Date.now() + 1000 * HOUR));
    expect(await request(noSla)).toMatchObject({ remindedAt: null, escalatedAt: null });
  });

  it("runs through the scheduler as a per-company job with counts only", async () => {
    const { id } = await start("r5", { amount: 10 });
    const due = (await request(id)).dueAt!.getTime();
    const summary = await runJob("approval-sla", { triggeredBy: "CRON", now: new Date(due + HOUR) });
    expect(summary).toMatchObject({ companies: 2, success: 2, failed: 0 });
    const mine = summary.runs.find((r) => r.companyId === "c")!;
    expect(mine.result).toEqual({ overdue: 1, reminded: 1, escalated: 0, notifications: 2 });
    expect(Object.values(mine.result!).every((v) => typeof v === "number")).toBe(true);
    expect((await request(id)).remindedAt).not.toBeNull();
  });
  it("L4: a backlog of reminded requests waiting for escalation never starves new reminders", async () => {
    const now = new Date();
    // 520 requests already reminded, escalation not due yet (24 h SLA, due an hour ago): more than one batch.
    await db.approvalRequest.createMany({ data: Array.from({ length: 520 }, (_, i) => ({
      companyId: "c", module: "SLA_TEST", entityType: "Backlog", entityId: `b${i}`, title: `Backlog ${i}`, requesterUserId: "u-emp",
      stepsJson: [{ level: 1, approverType: "ROLE", role: "HR", userId: null, userIds: ["u-hr"], slaHours: 24 }],
      dueAt: new Date(now.getTime() - 2 * HOUR - i * 1000), remindedAt: new Date(now.getTime() - HOUR),
    })) });
    const { id } = await start("fresh", { amount: 10 });
    await db.approvalRequest.update({ where: { id }, data: { dueAt: new Date(now.getTime() - 60_000) } });
    const result = await runApprovalSla(db, "c", now);
    expect(result).toMatchObject({ reminded: 1, escalated: 0 });
    expect((await request(id)).remindedAt).not.toBeNull();
    // Escalations are read by their own due time: the 20 oldest (b500..b519) are due 500 s before the others.
    const later = await runApprovalSla(db, "c", new Date(now.getTime() + 22 * HOUR - 499_500));
    expect(later).toMatchObject({ reminded: 0, escalated: 20 });
    expect(await db.approvalRequest.count({ where: { entityType: "Backlog", escalatedAt: { not: null } } })).toBe(20);
  });
});
