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

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { getApprovalHandler } from "../src/lib/approval-handlers";
import { shiftSwapHandler } from "../src/lib/handlers/shift-swap";
import { GET as listSwaps, POST as requestSwap } from "../src/app/api/shifts/swaps/route";
import { POST as actOnSwap } from "../src/app/api/shifts/swaps/[id]/route";
import { POST as bulkAssign } from "../src/app/api/shifts/roster/route";
import { resolveShift } from "../src/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const json = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const E1: Who = { sub: "u-e1", role: "EMPLOYEE", employeeId: "e1" };
const E2: Who = { sub: "u-e2", role: "EMPLOYEE", employeeId: "e2" };
const OTHER: Who = { sub: "u2-e", role: "EMPLOYEE", employeeId: "e9", companyId: "c2" };
const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("shift swaps (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  const D = (n: number) => addCalendarDays(today, 10 + n);

  const ask = async (who: Who, body: Record<string, unknown>) => { actAs(who); return requestSwap(json("POST", "/api/shifts/swaps", body), undefined); };
  const act = async (who: Who, id: string, body: Record<string, unknown>) => { actAs(who); return actOnSwap(json("POST", `/api/shifts/swaps/${id}`, body), { params: Promise.resolve({ id }) }); };
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const swapOn = async (n: number, target = "e2") => {
    const made = await ask(E1, { targetId: target, date: iso(D(n)), reason: "Family function" });
    expect(made.status).toBe(201);
    return (await made.json()).swap.id as string;
  };

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-swap-test-"));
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
    // Seven working days: the company weekly off never interferes with these dates.
    await db.shiftType.createMany({ data: [
      { id: "A", companyId: "c", name: "Morning", code: "A", startTime: "06:00", endTime: "14:00", workingDays: 7 },
      { id: "B", companyId: "c", name: "Evening", code: "B", startTime: "14:00", endTime: "22:00", workingDays: 7 },
      { id: "X", companyId: "c2", name: "Other", code: "X", startTime: "09:00", endTime: "17:00", workingDays: 7 },
    ] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-e1", "EMPLOYEE"), user("u-e2", "EMPLOYEE"), user("u-e3", "EMPLOYEE"), user("u-e4", "EMPLOYEE"), user("u-e5", "EMPLOYEE"), user("u-e6", "EMPLOYEE"), user("u2-e", "EMPLOYEE", "c2")] });
    const employee = (id: string, locationId: string, defaultShiftId: string | null, userId: string | null, companyId = "c") => ({ id, companyId, employeeCode: id, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), locationId, defaultShiftId, userId });
    await db.employee.createMany({ data: [
      employee("e-hr", "L1", "B", "u-hr"),
      employee("e1", "L1", "A", "u-e1"),
      employee("e2", "L1", "B", "u-e2"),
      employee("e3", "L2", "B", "u-e3"),
      employee("e4", "L1", "B", "u-e4"),
      employee("e5", "L1", "B", "u-e5"),
      employee("e6", "L1", "A", "u-e6"),
      employee("e7", "L1", "B", null),
      employee("e9", "L9", "X", "u2-e", "c2"),
    ] });
    // e4 on approved leave on D(0); e5's rotation is off on D(0).
    await db.leaveType.create({ data: { id: "lt", companyId: "c", name: "Casual", code: "CL" } });
    await db.leaveRequest.create({ data: { employeeId: "e4", leaveTypeId: "lt", startDate: D(0), endDate: D(0), days: 1, reason: "Leave", status: "APPROVED" } });
    const rotation = await db.shiftRotation.create({ data: { companyId: "c", name: "B-off", patternJson: [{ shiftTypeId: "B", days: 1 }, { shiftTypeId: null, days: 1 }], cycleDays: 2 } });
    await db.rotationAssignment.create({ data: { rotationId: rotation.id, employeeId: "e5", startDate: D(-1) } });
    await db.plantHoliday.create({ data: { companyId: "c", locationId: "L1", name: "Plant fair", date: D(20) } });
  }, 180_000);

  beforeEach(() => actAs(ADMIN));

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("registers the SHIFT_SWAP handler", () => {
    expect(getApprovalHandler("SHIFT_SWAP")).toBe(shiftSwapHandler);
  });

  it("refuses swaps that are not two scheduled shifts at one plant on a future, open date", async () => {
    const date = iso(D(0));
    expect((await ask(E1, { targetId: "e1", date })).status).toBe(400);
    expect((await ask(E1, { targetId: "e3", date })).status).toBe(409); // other plant
    expect((await ask(E1, { targetId: "e9", date })).status).toBe(404); // other company
    expect((await ask(E1, { targetId: "e7", date })).status).toBe(409); // no login to accept
    expect((await ask(E1, { targetId: "e2", date: iso(today) })).status).toBe(400);
    expect((await ask(E1, { targetId: "e6", date })).status).toBe(409); // same shift
    const leave = await ask(E1, { targetId: "e4", date });
    expect(leave.status).toBe(409);
    expect((await leave.json()).error).toMatch(/leave/);
    const off = await ask(E1, { targetId: "e5", date });
    expect((await off.json()).error).toMatch(/week-off/);
    const holiday = await ask(E1, { targetId: "e2", date: iso(D(20)) });
    expect((await holiday.json()).error).toMatch(/holiday/);
    const run = await db.payrollRun.create({ data: { companyId: "c", month: date.slice(0, 7), status: "COMPLETED" } });
    expect((await ask(E1, { targetId: "e2", date })).status).toBe(409);
    await db.payrollRun.delete({ where: { id: run.id } });
    actAs(ADMIN);
    expect((await requestSwap(json("POST", "/api/shifts/swaps", { targetId: "e2", date }), undefined)).status).toBe(403); // no employee record
    expect(await db.shiftSwapRequest.count()).toBe(0);
  });

  it("runs a swap end to end: request, accept, approve, swapped roster", async () => {
    const id = await swapOn(0);
    expect(await db.notification.count({ where: { userId: "u-e2" } })).toBe(1);
    expect((await ask(E1, { targetId: "e2", date: iso(D(0)) })).status).toBe(409); // already pending
    expect((await act(E1, id, { action: "accept" })).status).toBe(403);
    const listed = await (await (actAs(E2), listSwaps(json("GET", "/api/shifts/swaps"), undefined))).json();
    expect(listed.toMe.map((s: { id: string }) => s.id)).toEqual([id]);
    expect(listed.toMe[0]).toMatchObject({ stage: "COLLEAGUE", fromShift: { code: "A" }, toShift: { code: "B" } });
    actAs(OTHER);
    expect((await act(OTHER, id, { action: "accept" })).status).toBe(404);

    const accepted = await act(E2, id, { action: "accept" });
    expect(accepted.status).toBe(200);
    const swap = await db.shiftSwapRequest.findUniqueOrThrow({ where: { id } });
    expect(swap.approvalRequestId).toBeTruthy();
    expect((await act(E2, id, { action: "decline" })).status).toBe(409);
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: swap.approvalRequestId! } });
    expect([approval.module, approval.requesterUserId, approval.subjectEmployeeId]).toEqual(["SHIFT_SWAP", "u-e1", "e1"]);

    await decide(HR, approval.id, "APPROVE");
    const done = await db.shiftSwapRequest.findUniqueOrThrow({ where: { id } });
    expect(done.status).toBe("APPROVED");
    expect(done.assignmentId).toBeTruthy();
    expect((await resolveShift("c", "e1", D(0)))?.id).toBe("B");
    expect((await resolveShift("c", "e2", D(0)))?.id).toBe("A");
    // Only that day changes.
    expect((await resolveShift("c", "e1", D(1)))?.id).toBe("A");
    expect(await db.shiftAssignment.count({ where: { startDate: D(0), endDate: D(0) } })).toBe(2);
    expect(await db.auditLog.count({ where: { action: "SHIFT_SWAP_APPLIED", entityId: id } })).toBe(1);
  });

  it("closes the request when approvers reject, the colleague declines or the requester cancels", async () => {
    const rejected = await swapOn(1);
    await act(E2, rejected, { action: "accept" });
    const approvalId = (await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: rejected } })).approvalRequestId!;
    await decide(HR, approvalId, "REJECT", "Short-staffed on the morning line");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: rejected } })).status).toBe("REJECTED");
    expect((await resolveShift("c", "e1", D(1)))?.id).toBe("A");

    const declined = await swapOn(2);
    expect((await act(E2, declined, { action: "decline", reason: "Busy" })).status).toBe(200);
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: declined } })).status).toBe("REJECTED");

    const early = await swapOn(3);
    expect((await act(E2, early, { action: "cancel" })).status).toBe(403);
    expect((await act(E1, early, { action: "cancel" })).status).toBe(200);
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: early } })).status).toBe("CANCELLED");
    expect((await act(E2, early, { action: "accept" })).status).toBe(409);

    const late = await swapOn(4);
    await act(E2, late, { action: "accept" });
    expect((await act(E1, late, { action: "cancel", reason: "Plans changed" })).status).toBe(200);
    const row = await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: late } });
    expect(row.status).toBe("CANCELLED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } })).status).toBe("CANCELLED");
  });

  it("refuses approval by the colleague and after the roster changed, rolling the decision back", async () => {
    const withHr = await swapOn(5, "e-hr");
    expect((await act(HR, withHr, { action: "accept" })).status).toBe(200);
    const hrApproval = (await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: withHr } })).approvalRequestId!;
    await expect(decide(HR, hrApproval, "APPROVE")).rejects.toThrow(/cannot approve/);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: hrApproval } })).status).toBe("PENDING");
    await decide(ADMIN, hrApproval, "APPROVE");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: withHr } })).status).toBe("APPROVED");

    const changed = await swapOn(6);
    await act(E2, changed, { action: "accept" });
    actAs(ADMIN);
    expect((await bulkAssign(json("POST", "/api/shifts/roster", { employeeIds: ["e2"], shiftTypeId: "A", startDate: iso(D(6)), endDate: iso(D(6)) }), undefined)).status).toBe(201);
    const approvalId = (await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: changed } })).approvalRequestId!;
    await expect(decide(ADMIN, approvalId, "APPROVE")).rejects.toThrow(/same shift|roster/);
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: changed } })).status).toBe("PENDING");
    await decide(ADMIN, approvalId, "REJECT", "Roster changed");
    expect((await db.shiftSwapRequest.findUniqueOrThrow({ where: { id: changed } })).status).toBe("REJECTED");
  });

  it("lists colleagues with their shift for a date, and keeps tenants apart", async () => {
    actAs(E1);
    const view = await (await listSwaps(json("GET", `/api/shifts/swaps?view=colleagues&date=${iso(D(8))}`), undefined)).json();
    expect(view.me).toMatchObject({ status: "SHIFT", shift: { code: "A" } });
    const ids = view.colleagues.map((c: { id: string }) => c.id);
    expect(ids).toContain("e2");
    expect(ids).not.toContain("e3");
    expect(ids).not.toContain("e7");
    expect(ids).not.toContain("e9");
    actAs(OTHER);
    const theirs = await (await listSwaps(json("GET", "/api/shifts/swaps"), undefined)).json();
    expect([theirs.mine, theirs.toMe, theirs.all]).toEqual([[], [], []]);
    actAs(HR);
    expect((await (await listSwaps(json("GET", "/api/shifts/swaps"), undefined)).json()).all.length).toBe(7);
  });
});
