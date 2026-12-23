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
 * Separation workflow against a real embedded PostgreSQL (real migrations,
 * including the one-open-separation partial index). Auth is mocked at the
 * session boundary; approvals are decided through the engine.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, cancelApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/separation";
import { GET as listSeparations, POST as createSeparation } from "../src/app/api/separations/route";
import { GET as getSeparation, PATCH as actOnSeparation } from "../src/app/api/separations/[id]/route";
import { GET as listEmployees } from "../src/app/api/employees/route";
import { GET as getEmployee, PATCH as patchEmployee, DELETE as exitEmployee } from "../src/app/api/employees/[id]/route";
import { GET as settlementGet, POST as settlementPost } from "../src/app/api/settlements/route";
import { getCompanySettings } from "../src/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const iso = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const post = (body: unknown) => createSeparation(send("POST", "/api/separations", body), undefined);
const act = (id: string, body: unknown) => actOnSeparation(send("PATCH", `/api/separations/${id}`, body), ctx(id));
const list = async (query = "") => (await (await listSeparations(send("GET", `/api/separations${query}`), undefined)).json());
const row = (id: string) => shared.db.separation.findUniqueOrThrow({ where: { id } });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

let seq = 0;
/** An employee with a login (role EMPLOYEE unless given). */
async function person(data: Record<string, unknown> = {}, role = "EMPLOYEE") {
  const n = ++seq;
  const user = await shared.db.user.create({ data: { id: `u-p${n}`, companyId: "c", email: `p${n}@example.test`, passwordHash: "x", role: role as never, mustChangePassword: false } });
  const employee = await shared.db.employee.create({ data: { id: `e-p${n}`, companyId: "c", firstName: `P${n}`, lastName: "Person", employeeCode: `P${n}`, email: `p${n}@example.test`, dateOfJoining: new Date("2020-01-01"), userId: user.id, ...data } });
  return { employee, who: { sub: user.id, role, employeeId: employee.id } as Who };
}

describe("separation workflow", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let today: Date;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-separation-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-admin2", "u-admin2"), employee("e-hr", "u-hr"), employee("e2-x", null, "c2")] });
    today = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c")).timezone);
  }, 180_000);

  beforeEach(() => as(ADMIN));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("runs resignation -> approval -> notice -> relieve -> EXITED with history, one open case at a time", async () => {
    const { employee, who } = await person({ noticePeriodDays: 30 });
    as(who);
    const created = await post({ action: "resign", reason: "Moving to another city" });
    expect(created.status).toBe(201);
    const { separation } = await created.json();
    expect(separation).toMatchObject({ type: "RESIGNATION", stage: "REQUESTED", noticeDays: 30 });
    expect(separation.approvalRequestId).toBeTruthy();
    expect((await post({ action: "resign", reason: "Again" })).status).toBe(409);
    // The database itself allows one open separation per employee.
    await expect(shared.db.separation.create({ data: { companyId: "c", employeeId: employee.id, type: "TERMINATION", reason: "x", requestedOn: today, createdById: "u-hr" } })).rejects.toMatchObject({ code: "P2002" });

    as(HR);
    let emp = (await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee;
    expect(emp.lifecycle).toBe("Resigned");
    expect(((await (await listEmployees(send("GET", "/api/employees?lifecycle=Resigned"), undefined)).json()).employees as { id: string }[]).map((e) => e.id)).toContain(employee.id);
    // An administrator cannot bypass the case with a direct exit.
    as(ADMIN);
    expect((await patchEmployee(send("PATCH", `/api/employees/${employee.id}`, { status: "EXITED" }), ctx(employee.id))).status).toBe(409);
    expect((await exitEmployee(send("DELETE", `/api/employees/${employee.id}`), ctx(employee.id))).status).toBe(409);

    // The employee cannot approve or relieve themself.
    await expect(decide(who, separation.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(HR, separation.approvalRequestId, "APPROVE");
    let s = await row(separation.id);
    expect(s.stage).toBe("NOTICE");
    expect(iso(s.noticeStart)).toBe(iso(today));
    expect(iso(s.expectedLastDay)).toBe(iso(addCalendarDays(today, 29)));
    expect(s.decidedById).toBe("u-hr");
    expect(await shared.db.notification.count({ where: { userId: who.sub, link: "/separations" } })).toBe(1);

    as(who);
    expect((await act(separation.id, { action: "relieve", actualLastDay: iso(today) })).status).toBe(403);
    as(HR);
    expect((await act(separation.id, { action: "relieve", actualLastDay: iso(addCalendarDays(today, 1)) })).status).toBe(400);
    expect((await act(separation.id, { action: "terms", noticeWaivedDays: 31 })).status).toBe(400);
    expect((await act(separation.id, { action: "terms", noticeWaivedDays: 9 })).status).toBe(200);
    expect(iso((await row(separation.id)).expectedLastDay)).toBe(iso(addCalendarDays(today, 20)));
    const before = await shared.db.user.findUniqueOrThrow({ where: { id: who.sub } });
    const relieved = await act(separation.id, { action: "relieve", actualLastDay: iso(today) });
    expect(relieved.status).toBe(200);
    expect((await relieved.json()).noticeShortfallDays).toBe(20); // 30 days - 1 served - 9 waived
    s = await row(separation.id);
    expect([s.stage, iso(s.actualLastDay), s.noticeWaivedDays]).toEqual(["RELIEVED", iso(today), 9]);
    const exited = await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id }, include: { user: true } });
    expect([exited.status, iso(exited.dateOfLeaving), exited.user!.isActive, exited.user!.tokenVersion]).toEqual(["EXITED", iso(today), false, before.tokenVersion + 1]);
    expect(await shared.db.auditLog.count({ where: { entityId: employee.id, action: "EMPLOYEE_EXITED" } })).toBe(1);
    const history = await shared.db.employeeStatusHistory.findMany({ where: { employeeId: employee.id }, orderBy: { createdAt: "asc" } });
    expect(history.map((h) => [h.fromStatus, h.toStatus, h.lifecycle])).toEqual([["ACTIVE", "ACTIVE", "Resigned"], ["ACTIVE", "ACTIVE", "Notice"], ["ACTIVE", "EXITED", "Relieved"]]);
    expect((await act(separation.id, { action: "relieve", actualLastDay: iso(today) })).status).toBe(409);

    emp = (await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee;
    expect(emp.lifecycle).toBe("Relieved");
    expect(emp.statusHistory).toHaveLength(3);
    expect(emp.separations[0]).toMatchObject({ id: separation.id, stage: "RELIEVED", noticeShortfallDays: 20 });
    const detail = await (await getSeparation(send("GET", `/api/separations/${separation.id}`), ctx(separation.id))).json();
    expect(detail.timeline.map((t: { step: string }) => t.step)).toEqual(["REQUESTED", "APPROVED", "NOTICE_TERMS", "RELIEVED"]);
    expect(detail.approvals[0]).toMatchObject({ module: "SEPARATION", status: "APPROVED" });
  });

  it("needs HR to enter a notice period when the contract has none, and never defaults it", async () => {
    const { who } = await person();
    as(who);
    const { separation } = await (await post({ action: "resign", reason: "Studies", requestedLastDay: iso(addCalendarDays(today, 10)) })).json();
    expect(separation.noticeDays).toBe(0);
    as(HR);
    expect((await list("?tab=open")).separations.find((x: { id: string }) => x.id === separation.id).noticeDaysPending).toBe(true);
    await expect(decide(HR, separation.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect((await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: separation.approvalRequestId } })).status).toBe("PENDING");
    expect((await act(separation.id, { action: "terms", noticeDays: 15 })).status).toBe(200);
    await decide(HR, separation.approvalRequestId, "APPROVE");
    const s = await row(separation.id);
    expect([s.stage, s.noticeDays, iso(s.expectedLastDay)]).toEqual(["NOTICE", 15, iso(addCalendarDays(today, 14))]);
  });

  it("withdraws: by the employee while pending (approval cancelled), by HR during notice, and by rejection", async () => {
    const { employee, who } = await person({ noticePeriodDays: 30 });
    as(who);
    const first = (await (await post({ action: "resign", reason: "Changed my mind later" })).json()).separation;
    expect((await act(first.id, { action: "withdraw", reason: "Staying on" })).status).toBe(200);
    expect((await row(first.id)).stage).toBe("WITHDRAWN");
    expect((await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: first.approvalRequestId } })).status).toBe("CANCELLED");

    const second = (await (await post({ action: "resign", reason: "Second try" })).json()).separation;
    await decide(HR, second.approvalRequestId, "APPROVE");
    as(HR);
    expect((await act(second.id, { action: "withdraw", reason: "Counter offer accepted" })).status).toBe(200);
    expect((await row(second.id)).stage).toBe("WITHDRAWN");
    expect((await act(second.id, { action: "withdraw", reason: "again" })).status).toBe(409);

    as(who);
    const third = (await (await post({ action: "resign", reason: "Third" })).json()).separation;
    await expect(decide(HR, third.approvalRequestId, "REJECT")).rejects.toMatchObject({ status: 400 }); // a reason is required
    await decide(HR, third.approvalRequestId, "REJECT", "Project critical; talk to your manager");
    const rejected = await row(third.id);
    expect(rejected.stage).toBe("WITHDRAWN");
    expect(rejected.stepsJson).toEqual(expect.arrayContaining([expect.objectContaining({ step: "REJECTED", note: "Project critical; talk to your manager" })]));

    // Cancelling from the approvals inbox withdraws as well.
    const fourth = (await (await post({ action: "resign", reason: "Fourth" })).json()).separation;
    await shared.db.$transaction((tx) => cancelApproval(tx, { requestId: fourth.approvalRequestId, session: sessionOf(who), reason: "Oops" }));
    expect((await row(fourth.id)).stage).toBe("WITHDRAWN");
    expect((await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id } })).status).toBe("ACTIVE");
    as(HR);
    expect((await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee.lifecycle).toBe("Live");
  });

  it("lets HR initiate a termination with guards, and relieves it as Terminated", async () => {
    const { employee } = await person();
    as(HR);
    expect((await post({ action: "initiate", employeeId: employee.id, type: "TERMINATION", reason: "Misconduct" })).status).toBe(400); // no notice period on record
    expect((await post({ action: "initiate", employeeId: "e-hr", type: "TERMINATION", reason: "x", noticeDays: 0 })).status).toBe(403); // own record
    expect((await post({ action: "initiate", employeeId: "e-admin2", type: "TERMINATION", reason: "x", noticeDays: 0 })).status).toBe(403); // an administrator
    expect((await post({ action: "initiate", employeeId: employee.id, type: "RESIGNATION", reason: "x", noticeDays: 0 })).status).toBe(400);
    const created = await post({ action: "initiate", employeeId: employee.id, type: "TERMINATION", reason: "Misconduct after inquiry", noticeDays: 0 });
    expect(created.status).toBe(201);
    const { separation } = await created.json();
    expect((await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee.lifecycle).toBe("Live");
    // HR raised it, so HR cannot decide it; an administrator does.
    await expect(decide(HR, separation.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(ADMIN, separation.approvalRequestId, "APPROVE");
    expect(iso((await row(separation.id)).expectedLastDay)).toBe(iso(today));
    expect((await act(separation.id, { action: "relieve", actualLastDay: iso(today) })).status).toBe(200);
    expect((await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee.lifecycle).toBe("Terminated");
    expect(((await list("?type=TERMINATION&tab=done")).separations as { id: string; lifecycle: string }[]).find((x) => x.id === separation.id)?.lifecycle).toBe("Terminated");
  });

  it("declares absconding only after two notices and an approval, never on its own", async () => {
    const { employee, who } = await person({ noticePeriodDays: 30 });
    const absentSince = addCalendarDays(today, -20);
    as(HR);
    expect((await post({ action: "absconding", employeeId: employee.id, absentSince: iso(addCalendarDays(today, 1)), reason: "Not reporting" })).status).toBe(400);
    const created = await post({ action: "absconding", employeeId: employee.id, absentSince: iso(absentSince), reason: "Not reporting since" });
    expect(created.status).toBe(201);
    const { separation } = await created.json();
    expect(separation.approvalRequestId).toBeNull();
    expect((await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id } })).status).toBe("ACTIVE");
    expect((await list("?tab=absconding")).separations.find((x: { id: string }) => x.id === separation.id).lifecycle).toBe("Absconding");

    expect((await act(separation.id, { action: "declare" })).status).toBe(409);
    expect((await act(separation.id, { action: "notice", step: "SECOND_NOTICE", on: iso(addCalendarDays(today, -10)), ref: "RPAD-2" })).status).toBe(400);
    expect((await act(separation.id, { action: "notice", step: "FIRST_NOTICE", on: iso(addCalendarDays(today, -25)), ref: "RPAD-1" })).status).toBe(400); // before the absence
    expect((await act(separation.id, { action: "notice", step: "FIRST_NOTICE", on: iso(addCalendarDays(today, -15)), ref: "RPAD-1" })).status).toBe(200);
    expect((await act(separation.id, { action: "notice", step: "FIRST_NOTICE", on: iso(addCalendarDays(today, -14)), ref: "RPAD-1b" })).status).toBe(409);
    expect((await act(separation.id, { action: "declare" })).status).toBe(409); // one notice only
    expect((await act(separation.id, { action: "notice", step: "SECOND_NOTICE", on: iso(addCalendarDays(today, -16)), ref: "RPAD-2" })).status).toBe(400); // before the first
    expect((await act(separation.id, { action: "notice", step: "SECOND_NOTICE", on: iso(addCalendarDays(today, -8)), ref: "RPAD-2" })).status).toBe(200);
    as(who);
    expect((await act(separation.id, { action: "declare" })).status).toBe(403);
    as(HR);
    const declared = await act(separation.id, { action: "declare" });
    expect(declared.status).toBe(200);
    const { separation: pending } = await declared.json();
    expect(pending.approvalRequestId).toBeTruthy();
    // Still employed until someone approves.
    expect((await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id } })).status).toBe("ACTIVE");
    expect((await act(separation.id, { action: "notice", step: "FINAL_NOTICE", on: iso(today), ref: "SC-1" })).status).toBe(409);
    expect((await act(separation.id, { action: "relieve", actualLastDay: iso(today) })).status).toBe(409);

    // Rejection keeps the case open; a second declaration can be approved.
    await decide(ADMIN, pending.approvalRequestId, "REJECT", "Send a show-cause notice first");
    expect((await row(separation.id)).stage).toBe("REQUESTED");
    expect((await act(separation.id, { action: "notice", step: "FINAL_NOTICE", on: iso(today), ref: "SC-1" })).status).toBe(200);
    const again = (await (await act(separation.id, { action: "declare" })).json()).separation;
    await decide(ADMIN, again.approvalRequestId, "APPROVE");
    const s = await row(separation.id);
    expect([s.stage, iso(s.actualLastDay)]).toEqual(["RELIEVED", iso(addCalendarDays(absentSince, -1))]);
    const exited = await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id }, include: { user: true } });
    expect([exited.status, iso(exited.dateOfLeaving), exited.user!.isActive]).toEqual(["EXITED", iso(addCalendarDays(absentSince, -1)), false]);
    expect((await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee.lifecycle).toBe("Terminated");
    // Nobody else was marked absconding.
    expect(await shared.db.separation.count({ where: { type: "ABSCONDING" } })).toBe(1);
  });

  it("withdraws an absconding case when the worker returns", async () => {
    const { employee } = await person({ noticePeriodDays: 30 });
    as(HR);
    const { separation } = await (await post({ action: "absconding", employeeId: employee.id, absentSince: iso(addCalendarDays(today, -5)), reason: "Absent" })).json();
    expect((await act(separation.id, { action: "withdraw", reason: "Reported back with a medical certificate" })).status).toBe(200);
    expect((await row(separation.id)).stage).toBe("WITHDRAWN");
    const history = await shared.db.employeeStatusHistory.findMany({ where: { employeeId: employee.id }, orderBy: { createdAt: "asc" } });
    expect(history.map((h) => h.lifecycle)).toEqual(["Absconding", "Live"]);
  });

  it("prefills the settlement from the relieved separation and closes the case when paid", async () => {
    const { employee, who } = await person({ noticePeriodDays: 10 });
    as(who);
    const { separation } = await (await post({ action: "resign", reason: "Relocating" })).json();
    await decide(HR, separation.approvalRequestId, "APPROVE");
    as(HR);
    await act(separation.id, { action: "relieve", actualLastDay: iso(today), noticeWaivedDays: 2 });
    const prefill = await (await settlementGet(send("GET", `/api/settlements?prefill=${employee.employeeCode}`), undefined)).json();
    expect(prefill).toMatchObject({ lastDay: iso(today), separation: { type: "RESIGNATION", lastDay: iso(today), noticeDays: 10, noticeWaivedDays: 2, noticeShortfallDays: 7 } });

    const exitCase = await shared.db.exitCase.create({ data: { employeeId: employee.id, lastDay: today, preparedBy: "u-hr", reviewer: "u-admin2", status: "APPROVED", handover: {}, breakdown: {}, net: 1000 } });
    as(ADMIN);
    const paid = await settlementPost(send("POST", "/api/settlements", { action: "pay", id: exitCase.id, reference: "UTR123", paidOn: iso(today) }), undefined);
    expect(paid.status).toBe(200);
    expect((await row(separation.id)).stage).toBe("CLOSED");
    expect((await (await getEmployee(send("GET", `/api/employees/${employee.id}`), ctx(employee.id))).json()).employee.lifecycle).toBe("Relieved");
  });

  it("keeps companies apart and records history on direct status changes", async () => {
    const { employee, who } = await person({ noticePeriodDays: 5 });
    as(who);
    const { separation } = await (await post({ action: "resign", reason: "Tenant test" })).json();
    as(OTHER);
    expect((await getSeparation(send("GET", `/api/separations/${separation.id}`), ctx(separation.id))).status).toBe(404);
    expect((await act(separation.id, { action: "withdraw", reason: "x" })).status).toBe(404);
    expect((await list()).separations).toHaveLength(0);
    expect((await post({ action: "initiate", employeeId: employee.id, type: "TERMINATION", reason: "x", noticeDays: 0 })).status).toBe(404);
    as(HR);
    expect((await post({ action: "absconding", employeeId: "e2-x", absentSince: iso(today), reason: "x", noticeDays: 0 })).status).toBe(404);

    // Direct exit and rehire via PATCH still work (no open case) and are recorded.
    const { employee: other } = await person();
    as(ADMIN);
    expect((await patchEmployee(send("PATCH", `/api/employees/${other.id}`, { status: "SUSPENDED", noticePeriodDays: 45, probationEndsOn: "2020-06-30", confirmedOn: "2020-07-01" }), ctx(other.id))).status).toBe(200);
    expect((await patchEmployee(send("PATCH", `/api/employees/${other.id}`, { confirmedOn: "2019-12-31" }), ctx(other.id))).status).toBe(400);
    expect((await patchEmployee(send("PATCH", `/api/employees/${other.id}`, { status: "EXITED" }), ctx(other.id))).status).toBe(200);
    expect((await patchEmployee(send("PATCH", `/api/employees/${other.id}`, { status: "ACTIVE" }), ctx(other.id))).status).toBe(200);
    const saved = await shared.db.employee.findUniqueOrThrow({ where: { id: other.id } });
    expect([saved.noticePeriodDays, iso(saved.probationEndsOn), iso(saved.confirmedOn)]).toEqual([45, "2020-06-30", "2020-07-01"]);
    const history = await shared.db.employeeStatusHistory.findMany({ where: { employeeId: other.id }, orderBy: { createdAt: "asc" } });
    expect(history.map((h) => [h.fromStatus, h.toStatus, h.lifecycle])).toEqual([["ACTIVE", "SUSPENDED", "Live"], ["SUSPENDED", "EXITED", "Left"], ["EXITED", "ACTIVE", "Live"]]);
    // HR cannot change their own notice period.
    as(HR);
    expect((await patchEmployee(send("PATCH", "/api/employees/e-hr", { noticePeriodDays: 0 }), ctx("e-hr"))).status).toBe(403);
  });
});
