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
 * Disciplinary workflow against a real embedded PostgreSQL (real migrations,
 * including the one-pending-appeal partial index). Auth is mocked at the
 * session boundary; actions are decided through the approval engine.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, cancelApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/disciplinary";
import { GET as listCases, POST as raise } from "../src/app/api/disciplinary/route";
import { GET as getCase, POST as caseAction } from "../src/app/api/disciplinary/[id]/route";
import { GET as raiseCandidates } from "../src/app/api/disciplinary/employees/route";
import { GET as listLetters } from "../src/app/api/letters/route";
import { GET as getLetter } from "../src/app/api/letters/[id]/route";
import { naturalJustice, stageBeforeProposal, validateActionTerms } from "../src/lib/disciplinary";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const iso = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const ADMIN2: Who = { sub: "u-admin2", role: "ADMIN", employeeId: "e-admin2" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });

const raiseCase = (body: unknown) => raise(send("POST", "/api/disciplinary", body), undefined);
const act = (id: string, body: unknown) => caseAction(send("POST", `/api/disciplinary/${id}`, body), ctx(id));
const detail = async (id: string) => getCase(send("GET", `/api/disciplinary/${id}`), ctx(id));
const list = async (query = "") => (await (await listCases(send("GET", `/api/disciplinary${query}`), undefined)).json());
const row = (id: string) => shared.db.disciplinaryCase.findUniqueOrThrow({ where: { id } });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

let seq = 0;
/** An employee with a login (role EMPLOYEE), reporting to the manager unless told otherwise. */
async function worker(data: Record<string, unknown> = {}) {
  const n = ++seq;
  const user = await shared.db.user.create({ data: { id: `u-w${n}`, companyId: "c", email: `w${n}@example.test`, passwordHash: "x", role: "EMPLOYEE", mustChangePassword: false } });
  const employee = await shared.db.employee.create({ data: { id: `e-w${n}`, companyId: "c", firstName: `W${n}`, lastName: "Worker", employeeCode: `W${n}`, email: `w${n}@example.test`, dateOfJoining: new Date("2020-01-01"), userId: user.id, managerId: "e-mgr", ...data } });
  return { employee, who: { sub: user.id, role: "EMPLOYEE", employeeId: employee.id } as Who };
}

const incident = { category: "Absence without leave", severity: "MAJOR", description: "Absent on the night shift without intimation; supervisor report attached.", witnesses: [{ name: "Shift supervisor", statement: "Saw the empty station at 23:00" }] };

async function openCase(employeeId: string, who: Who = HR) {
  as(who);
  const res = await raiseCase({ ...incident, employeeId, incidentDate: iso(addCalendarDays(today, -2)) });
  expect(res.status).toBe(201);
  return (await res.json()).case as { id: string; caseNo: string };
}

let today: Date;

describe("disciplinary cases", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-disciplinary-test-"));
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
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-admin2", "u-admin2"), employee("e-hr", "u-hr"), employee("e-mgr", "u-mgr"), employee("e2-x", null, "c2")] });
    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  }, 180_000);

  beforeEach(() => as(HR));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("pure rules: natural justice, stage before proposal, action terms", () => {
    const at = (ms: number) => new Date(1_700_000_000_000 + ms);
    const d = (s: string) => new Date(`${s}T00:00:00Z`);
    expect(naturalJustice([], d("2026-01-10")).satisfied).toBe(false);
    const issued = [{ kind: "SHOW_CAUSE", on: d("2026-01-01"), createdAt: at(0) }, { kind: "REPLY_DUE", on: d("2026-01-08"), createdAt: at(0) }];
    expect(naturalJustice(issued, d("2026-01-08"))).toMatchObject({ showCauseIssued: true, replyBy: "2026-01-08", windowElapsed: false, satisfied: false });
    expect(naturalJustice(issued, d("2026-01-09"))).toMatchObject({ windowElapsed: true, satisfied: true });
    expect(naturalJustice([...issued, { kind: "REPLY_RECEIVED", on: d("2026-01-03"), createdAt: at(5) }], d("2026-01-04")).satisfied).toBe(true);
    // A newer notice needs its own reply; an extension moves the date.
    const again = [...issued, { kind: "REPLY_RECEIVED", on: d("2026-01-03"), createdAt: at(5) }, { kind: "SHOW_CAUSE", on: d("2026-01-04"), createdAt: at(9) }, { kind: "REPLY_DUE", on: d("2026-01-11"), createdAt: at(9) }];
    expect(naturalJustice(again, d("2026-01-05")).satisfied).toBe(false);
    expect(naturalJustice([...again, { kind: "REPLY_DUE", on: d("2026-01-20"), createdAt: at(12) }], d("2026-01-12")).satisfied).toBe(false);
    expect(stageBeforeProposal([{ kind: "RAISED" }])).toBe("OPEN");
    expect(stageBeforeProposal([{ kind: "SHOW_CAUSE" }])).toBe("SHOW_CAUSE");
    expect(stageBeforeProposal([{ kind: "SHOW_CAUSE" }, { kind: "HEARING" }])).toBe("ENQUIRY");
    expect(validateActionTerms("SUSPENSION", {})).toMatch(/start and end/);
    expect(validateActionTerms("SUSPENSION", { actionFrom: d("2026-01-05"), actionTo: d("2026-01-01") })).toMatch(/before it starts/);
    expect(validateActionTerms("FINE", {})).toMatch(/fine amount/);
    expect(validateActionTerms("WRITTEN_WARNING", { fineAmount: 10 })).toMatch(/only to a fine/);
    expect(validateActionTerms("WRITTEN_WARNING", {})).toBeNull();
  });

  it("manager raises for their own team only and sees a summary without the timeline", async () => {
    const { employee: member } = await worker();
    const { employee: outsider } = await worker({ managerId: null });
    as(MGR);
    const candidates = (await (await raiseCandidates(send("GET", "/api/disciplinary/employees"), undefined)).json()).employees as { id: string }[];
    expect(candidates.map((c) => c.id)).toContain(member.id);
    expect(candidates.map((c) => c.id)).not.toContain(outsider.id);
    expect(candidates.map((c) => c.id)).not.toContain("e-mgr");
    expect((await raiseCase({ ...incident, employeeId: outsider.id, incidentDate: iso(today) })).status).toBe(404);
    expect((await raiseCase({ ...incident, employeeId: "e-mgr", incidentDate: iso(today) })).status).toBe(403);
    expect((await raiseCase({ ...incident, employeeId: member.id, incidentDate: iso(addCalendarDays(today, 1)) })).status).toBe(400);
    const res = await raiseCase({ ...incident, employeeId: member.id, incidentDate: iso(today) });
    expect(res.status).toBe(201);
    const { case: created } = await res.json();
    expect(created.caseNo).toMatch(new RegExp(`^DC/${today.getUTCFullYear()}/\\d{4}$`));

    const mine = await list();
    const summary = mine.cases.find((c: { id: string }) => c.id === created.id);
    expect(summary.access).toBe("RAISER");
    const body = await (await detail(created.id)).json();
    expect(body.case.access).toBe("RAISER");
    expect(body.case.events).toBeUndefined();
    expect(body.viewer.canWithdraw).toBe(true);
    // A manager may not run the case.
    expect((await act(created.id, { action: "show_cause" })).status).toBe(403);
    expect((await act(created.id, { action: "note", kind: "NOTE", note: "x" })).status).toBe(403);
    // ...nor see other cases of their team raised by HR.
    const hrCase = await openCase(member.id, HR);
    as(MGR);
    expect((await detail(hrCase.id)).status).toBe(404);
    expect((await list()).cases.map((c: { id: string }) => c.id)).not.toContain(hrCase.id);
    // HR is told about the manager's case and sees every case.
    expect(await shared.db.notification.count({ where: { userId: "u-hr", link: `/disciplinary/${created.id}` } })).toBe(1);
    as(HR);
    expect((await list()).cases.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining([created.id, hrCase.id]));
    // The raiser may withdraw while the case is still open.
    as(MGR);
    expect((await act(created.id, { action: "withdraw", reason: "Raised by mistake" })).status).toBe(200);
    expect((await row(created.id)).status).toBe("WITHDRAWN");
    // An employee cannot raise cases; another tenant cannot see them.
    const { who } = await worker();
    as(who);
    expect((await raiseCase({ ...incident, employeeId: member.id, incidentDate: iso(today) })).status).toBe(403);
    as(OTHER);
    expect((await detail(hrCase.id)).status).toBe(404);
  });

  it("requires a show-cause and a reply (or the elapsed window) before an action; the employee sees only what was put to them", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);

    // Before any letter the employee cannot see the case at all.
    as(who);
    expect((await detail(kase.id)).status).toBe(404);
    expect((await list()).cases).toHaveLength(0);

    as(HR);
    let res = await act(kase.id, { action: "propose", proposed: "WRITTEN_WARNING", note: "Repeated absence" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/show-cause/i);
    expect((await act(kase.id, { action: "reply", text: "too early" })).status).toBe(409);

    res = await act(kase.id, { action: "show_cause", allegation: "You were absent from the night shift without leave." });
    expect(res.status).toBe(200);
    const { letterId } = await res.json();
    const letter = await shared.db.issuedLetter.findUniqueOrThrow({ where: { id: letterId } });
    expect(letter).toMatchObject({ kind: "SHOW_CAUSE", employeeId: employee.id, entityType: "DisciplinaryCase", entityId: kase.id });
    expect(letter.refNo).toMatch(new RegExp(`^SHOW_CAUSE/${today.getUTCFullYear()}/\\d{4}$`));
    expect(letter.body).toContain(letter.refNo);
    expect(letter.body).toContain(kase.caseNo);
    expect(letter.body).toContain(iso(addCalendarDays(today, 7))!); // default reply window
    expect(letter.body).toContain("absent from the night shift");
    expect((await row(kase.id)).status).toBe("SHOW_CAUSE");

    // Within the window and without a reply, no action can be proposed.
    res = await act(kase.id, { action: "propose", proposed: "WRITTEN_WARNING", note: "Repeated absence" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/reply/i);

    // Internal notes, an enquiry and a hearing.
    expect((await act(kase.id, { action: "note", kind: "NOTE", note: "SECRET-NOTE supervisor is biased" })).status).toBe(200);
    expect((await act(kase.id, { action: "note", kind: "HEARING", on: iso(addCalendarDays(today, 1)), note: "SECRET-HEARING panel A and B" })).status).toBe(200);
    expect((await row(kase.id)).status).toBe("ENQUIRY");

    // The employee now sees the case, limited.
    as(who);
    res = await detail(kase.id);
    expect(res.status).toBe(200);
    const seen = await res.json();
    const raw = JSON.stringify(seen);
    expect(seen.case.access).toBe("SUBJECT");
    expect(seen.case.description).toBeUndefined();
    expect(seen.case.witnesses).toBeUndefined();
    expect(raw).not.toContain("SECRET-NOTE");
    expect(raw).not.toContain("SECRET-HEARING");
    expect(raw).not.toContain("Shift supervisor");
    expect(raw).not.toContain("night shift without intimation");
    expect(seen.case.events.map((e: { kind: string }) => e.kind)).toEqual(["SHOW_CAUSE", "REPLY_DUE", "HEARING"]);
    expect(seen.case.replyBy).toBe(iso(addCalendarDays(today, 7)));
    expect(seen.case.letters.map((l: { refNo: string }) => l.refNo)).toEqual([letter.refNo]);
    expect(seen.case.canReply).toBe(true);
    expect((await list()).cases.map((c: { id: string }) => c.id)).toEqual([kase.id]);
    // ...and the letter, which another employee cannot.
    expect(((await (await listLetters(send("GET", "/api/letters?mine=1"), undefined)).json()).letters as { id: string }[]).map((l) => l.id)).toEqual([letterId]);
    expect((await getLetter(send("GET", `/api/letters/${letterId}`), ctx(letterId))).status).toBe(200);
    // The employee cannot run the case or note on it.
    expect((await act(kase.id, { action: "note", kind: "NOTE", note: "x" })).status).toBe(403);
    expect((await act(kase.id, { action: "propose", proposed: "NONE", note: "x" })).status).toBe(403);
    const { who: stranger } = await worker();
    as(stranger);
    expect((await getLetter(send("GET", `/api/letters/${letterId}`), ctx(letterId))).status).toBe(404);
    expect((await detail(kase.id)).status).toBe(404);

    // The employee replies; now an action can be proposed.
    as(who);
    expect((await act(kase.id, { action: "reply", text: "My child was in hospital that night." })).status).toBe(200);
    expect(await shared.db.notification.count({ where: { userId: "u-hr", title: { startsWith: "Reply received" } } })).toBeGreaterThan(0);
    as(HR);
    expect((await act(kase.id, { action: "propose", proposed: "SUSPENSION", note: "Second offence" })).status).toBe(400);
    res = await act(kase.id, { action: "propose", proposed: "WRITTEN_WARNING", note: "Reply considered; warning is proportionate." });
    expect(res.status).toBe(200);
    expect((await row(kase.id))).toMatchObject({ status: "DECISION_PENDING", proposedAction: "WRITTEN_WARNING", action: null });
    // While pending, nothing else moves and the employee does not see the proposal.
    expect((await act(kase.id, { action: "note", kind: "ENQUIRY", note: "x" })).status).toBe(409);
    as(who);
    expect((await (await detail(kase.id)).json()).case.action).toBeNull();
    expect(JSON.stringify(await (await detail(kase.id)).json())).not.toContain("WRITTEN_WARNING");
  });

  it("the window elapsing also allows an action; approval decides, rejection goes back a stage", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);
    expect((await act(kase.id, { action: "show_cause", replyDays: 3 })).status).toBe(200);
    const due = await shared.db.disciplinaryEvent.findFirstOrThrow({ where: { caseId: kase.id, kind: "REPLY_DUE" } });
    expect(iso(due.on)).toBe(iso(addCalendarDays(today, 3)));
    expect((await act(kase.id, { action: "extend_reply", replyBy: iso(addCalendarDays(today, 2)) })).status).toBe(400);
    expect((await act(kase.id, { action: "propose", proposed: "FINE", fineAmount: 250, note: "No reply" })).status).toBe(409);
    // The reply date passes without a reply.
    await shared.db.disciplinaryEvent.update({ where: { id: due.id }, data: { on: addCalendarDays(today, -1) } });

    let res = await act(kase.id, { action: "propose", proposed: "FINE", fineAmount: 250, note: "No reply received in time", appealDays: 10 });
    expect(res.status).toBe(200);
    const first = (await res.json()).approvalRequestId as string;
    // Proposer and employee cannot decide; a rejection returns to SHOW_CAUSE.
    await expect(decide(HR, first, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await expect(decide(who, first, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(ADMIN, first, "REJECT", "Fine is not proportionate");
    expect(await row(kase.id)).toMatchObject({ status: "SHOW_CAUSE", proposedAction: null, fineAmount: null, action: null });
    expect(await shared.db.disciplinaryEvent.count({ where: { caseId: kase.id, kind: "PROPOSAL_REJECTED" } })).toBe(1);

    // A cancelled proposal also goes back.
    res = await act(kase.id, { action: "propose", proposed: "FINE", fineAmount: 250, note: "Again" });
    const cancelled = (await res.json()).approvalRequestId as string;
    await shared.db.$transaction((tx) => cancelApproval(tx, { requestId: cancelled, session: sessionOf(HR), reason: "Will re-check" }));
    expect((await row(kase.id)).status).toBe("SHOW_CAUSE");

    res = await act(kase.id, { action: "propose", proposed: "FINE", fineAmount: 250, note: "No reply received in time", appealDays: 10 });
    const second = (await res.json()).approvalRequestId as string;
    await decide(ADMIN, second, "APPROVE", "Approved after review");
    const decided = await row(kase.id);
    expect(decided).toMatchObject({ status: "DECIDED", action: "FINE", decidedById: "u-admin", decisionNote: "Approved after review" });
    expect(Number(decided.fineAmount)).toBe(250);
    const letter = await shared.db.issuedLetter.findFirstOrThrow({ where: { entityId: kase.id, kind: "WARNING" } });
    expect(letter.refNo).toMatch(new RegExp(`^WARNING/${today.getUTCFullYear()}/\\d{4}$`));
    expect(letter.body).toContain("250.00");
    expect(letter.body).toContain(iso(addCalendarDays(today, 10))!); // appeal window chosen at proposal
    const appealBy = await shared.db.disciplinaryEvent.findFirstOrThrow({ where: { caseId: kase.id, kind: "APPEAL_BY" } });
    expect(iso(appealBy.on)).toBe(iso(addCalendarDays(today, 10)));
    expect(await shared.db.notification.count({ where: { userId: who.sub, link: `/disciplinary/${kase.id}`, title: { startsWith: "Decision" } } })).toBe(1);

    // The employee sees the decision; the appeal window is enforced.
    as(who);
    const seen = (await (await detail(kase.id)).json()).case;
    expect(seen).toMatchObject({ action: "FINE", fineAmount: "250.00", canAppeal: true, appealBy: iso(addCalendarDays(today, 10)) });
    await shared.db.disciplinaryEvent.update({ where: { id: appealBy.id }, data: { on: addCalendarDays(today, -1) } });
    res = await act(kase.id, { action: "appeal", grounds: "Too harsh" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/appeal window closed/);
    as(HR);
    expect((await act(kase.id, { action: "close" })).status).toBe(200);
    expect((await row(kase.id)).status).toBe("CLOSED");
  });

  it("warns the proposer when a fine is above the pay policy's monthly cap (audit needs-lead #17)", async () => {
    const proposeFine = async (data: Record<string, unknown>, fineAmount: number) => {
      const { employee } = await worker(data);
      const kase = await openCase(employee.id);
      expect((await act(kase.id, { action: "show_cause", replyDays: 3 })).status).toBe(200);
      const due = await shared.db.disciplinaryEvent.findFirstOrThrow({ where: { caseId: kase.id, kind: "REPLY_DUE" } });
      await shared.db.disciplinaryEvent.update({ where: { id: due.id }, data: { on: addCalendarDays(today, -1) } });
      const res = await act(kase.id, { action: "propose", proposed: "FINE", fineAmount, note: "No reply received in time" });
      expect(res.status).toBe(200);
      return (await res.json()) as { warning: string | null; approvalRequestId: string };
    };
    // Default policy: 3% of 10000 = 300 a month, recovery within 3 months (900).
    expect((await proposeFine({ baseSalary: 10000 }, 250)).warning).toBeNull();
    expect((await proposeFine({ baseSalary: 10000 }, 600)).warning).toMatch(/more than 3% .* over 2 month/);
    const beyond = await proposeFine({ baseSalary: 10000 }, 1500);
    expect(beyond.warning).toMatch(/at most 900.00 can be recovered/);
    expect(beyond.approvalRequestId).toBeTruthy(); // the warning never blocks the proposal
    expect((await proposeFine({}, 100)).warning).toMatch(/salary is not set up/);
    // A non-fine proposal carries no warning.
    const { employee } = await worker({ baseSalary: 10000 });
    const kase = await openCase(employee.id);
    const res = await act(kase.id, { action: "propose", proposed: "VERBAL_WARNING", note: "Talked to the worker" });
    expect((await res.json()).warning).toBeNull();
  });

  it("verbal warning and no action need no show-cause; verbal warning issues no letter and stays hidden from the employee", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);
    const res = await act(kase.id, { action: "propose", proposed: "VERBAL_WARNING", note: "Counselled on the shop floor" });
    expect(res.status).toBe(200);
    await decide(ADMIN, (await res.json()).approvalRequestId, "APPROVE");
    expect(await row(kase.id)).toMatchObject({ status: "DECIDED", action: "VERBAL_WARNING" });
    expect(await shared.db.issuedLetter.count({ where: { entityId: kase.id } })).toBe(0);
    as(who);
    expect((await detail(kase.id)).status).toBe(404);
    // No appeal window without a letter: HR can close straight away.
    as(HR);
    expect((await act(kase.id, { action: "close" })).status).toBe(200);
  });

  it("appeal: one per case, decided by someone other than the original decider, only to a lesser action, with a letter", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);
    await act(kase.id, { action: "show_cause" });
    as(who);
    await act(kase.id, { action: "reply", text: "I deny the charge." });
    as(HR);
    const from = iso(addCalendarDays(today, 3));
    const to = iso(addCalendarDays(today, 6));
    let res = await act(kase.id, { action: "propose", proposed: "SUSPENSION", actionFrom: from, actionTo: to, note: "Enquiry found the charge proved." });
    expect(res.status).toBe(200);
    await decide(ADMIN, (await res.json()).approvalRequestId, "APPROVE");
    const suspension = await shared.db.issuedLetter.findFirstOrThrow({ where: { entityId: kase.id, kind: "SUSPENSION" } });
    expect(suspension.body).toContain(`${from} to ${to}`);
    // The case cannot be closed while the appeal window is open.
    expect((await act(kase.id, { action: "close" })).status).toBe(409);

    as(HR);
    expect((await act(kase.id, { action: "appeal", grounds: "x" })).status).toBe(403);
    as(who);
    res = await act(kase.id, { action: "appeal", grounds: "The punishment is disproportionate to a first offence." });
    expect(res.status).toBe(200);
    expect((await row(kase.id)).status).toBe("APPEALED");
    expect((await act(kase.id, { action: "appeal", grounds: "again" })).status).toBe(409);
    // The partial unique index allows only one pending appeal.
    await expect(shared.db.disciplinaryAppeal.create({ data: { caseId: kase.id, filedOn: today, grounds: "dup" } })).rejects.toMatchObject({ code: "P2002" });

    // The original decider cannot decide the appeal; a harsher action is refused.
    as(ADMIN);
    res = await act(kase.id, { action: "decide_appeal", outcome: "REJECTED", decision: "x" });
    expect(res.status).toBe(403);
    as(HR);
    expect((await act(kase.id, { action: "decide_appeal", outcome: "MODIFIED", newAction: "TERMINATION", decision: "x" })).status).toBe(400);
    expect((await act(kase.id, { action: "decide_appeal", outcome: "MODIFIED", decision: "x" })).status).toBe(400);
    res = await act(kase.id, { action: "decide_appeal", outcome: "MODIFIED", newAction: "WRITTEN_WARNING", decision: "First offence; reduced to a warning." });
    expect(res.status).toBe(200);
    const { letterId } = await res.json();
    const letter = await shared.db.issuedLetter.findUniqueOrThrow({ where: { id: letterId } });
    expect(letter.kind).toBe("APPEAL_DECISION");
    expect(letter.refNo).toMatch(new RegExp(`^APPEAL_DECISION/${today.getUTCFullYear()}/\\d{4}$`));
    expect(letter.body).toContain("Written warning");
    const after = await row(kase.id);
    expect(after).toMatchObject({ status: "DECIDED", action: "WRITTEN_WARNING", actionFrom: null, actionTo: null });
    expect(await shared.db.disciplinaryAppeal.findFirstOrThrow({ where: { caseId: kase.id } })).toMatchObject({ status: "MODIFIED", newAction: "WRITTEN_WARNING", decidedById: "u-hr" });
    as(who);
    const seen = (await (await detail(kase.id)).json()).case;
    expect(seen.appeals[0]).toMatchObject({ status: "MODIFIED", newAction: "WRITTEN_WARNING" });
    expect(seen.letters.map((l: { kind: string }) => l.kind)).toEqual(["SHOW_CAUSE", "SUSPENSION", "APPEAL_DECISION"]);
    expect(seen.canAppeal).toBe(false);
    // After the appeal is decided the case can be closed.
    as(HR);
    expect((await act(kase.id, { action: "close" })).status).toBe(200);
  });

  it("termination is recorded only: the employee is not exited and HR is pointed to the Separation flow", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);
    await act(kase.id, { action: "show_cause" });
    as(who);
    await act(kase.id, { action: "reply", text: "No comment." });
    as(HR);
    const res = await act(kase.id, { action: "propose", proposed: "TERMINATION", note: "Gross misconduct proved in enquiry." });
    expect(res.status).toBe(200);
    await decide(ADMIN2, (await res.json()).approvalRequestId, "APPROVE");
    expect(await row(kase.id)).toMatchObject({ status: "DECIDED", action: "TERMINATION", decidedById: "u-admin2" });
    expect(await shared.db.issuedLetter.count({ where: { entityId: kase.id, kind: "TERMINATION" } })).toBe(1);
    expect((await shared.db.employee.findUniqueOrThrow({ where: { id: employee.id } })).status).toBe("ACTIVE");
    expect(await shared.db.separation.count({ where: { employeeId: employee.id } })).toBe(0);
    const full = (await (await detail(kase.id)).json()).case;
    expect(full.nextStep).toMatchObject({ href: "/separations" });
  });

  it("uses the company's active template and refuses a proposal whose decision letter cannot be filled", async () => {
    const { employee, who } = await worker();
    const kase = await openCase(employee.id);
    await shared.db.letterTemplate.create({ data: { companyId: "c", kind: "SHOW_CAUSE", name: "Standing orders notice", subject: "Notice {{refNo}}", body: "Dear {{employeeName}}, case {{caseNo}}: {{allegation}}. Reply by {{replyBy}}.", createdById: "u-hr" } });
    const res = await act(kase.id, { action: "show_cause", replyBy: iso(addCalendarDays(today, 5)) });
    const letter = await shared.db.issuedLetter.findUniqueOrThrow({ where: { id: (await res.json()).letterId } });
    expect(letter.subject).toBe(`Notice ${letter.refNo}`);
    expect(letter.body).toContain(`Reply by ${iso(addCalendarDays(today, 5))}.`);
    expect(letter.templateId).not.toBeNull();
    as(who);
    await act(kase.id, { action: "reply", text: "Sorry." });
    as(HR);
    await shared.db.letterTemplate.create({ data: { companyId: "c", kind: "WARNING", name: "Warning with witness", subject: "Warning {{refNo}}", body: "Witness: {{witnessName}}", createdById: "u-hr" } });
    const proposal = await act(kase.id, { action: "propose", proposed: "WRITTEN_WARNING", note: "Warning" });
    expect(proposal.status).toBe(400);
    expect((await proposal.json()).error).toMatch(/witnessName/);
    await shared.db.letterTemplate.updateMany({ where: { companyId: "c", kind: "WARNING" }, data: { isActive: false } });
  });
});
