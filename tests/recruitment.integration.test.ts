import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

// Recruitment end to end (requisition -> opening -> candidate -> interview ->
// offer -> employee) against the real migrations on a throwaway embedded PostgreSQL.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { cancelApproval, decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { companyDay } from "../src/lib/lifecycle";
import { GET as listRequisitions, POST as raiseRoute } from "../src/app/api/recruitment/requisitions/route";
import { GET as requisitionDetail, POST as requisitionAction } from "../src/app/api/recruitment/requisitions/[id]/route";
import { GET as listOpenings, PATCH as patchOpening, POST as createOpeningRoute } from "../src/app/api/recruitment/openings/route";
import { GET as listApplications, POST as addApplicationRoute } from "../src/app/api/recruitment/applications/route";
import { GET as applicationDetail, PATCH as editApplication, POST as applicationAction } from "../src/app/api/recruitment/applications/[id]/route";
import { GET as listInterviews, PATCH as patchInterview, POST as scheduleRoute } from "../src/app/api/recruitment/interviews/route";
import { GET as listOffers, POST as createOfferRoute } from "../src/app/api/recruitment/offers/route";
import { GET as offerDetail, POST as offerActionRoute } from "../src/app/api/recruitment/offers/[id]/route";
import { POST as convertRoute } from "../src/app/api/recruitment/offers/[id]/convert/route";

type Who = { sub: string; role: string; employeeId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: "c", employeeId: who.employeeId });
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hr-b", role: "HR" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const MGR2: Who = { sub: "u-mgr2", role: "MANAGER", employeeId: "e-mgr2" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-1" };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
type Route = (req: Request, ctx: never) => Promise<Response>;
async function call(who: Who, route: Route, method: string, path: string, body?: unknown, id?: string) {
  actAs(who);
  const response = await route(req(method, path, body), (id ? { params: Promise.resolve({ id }) } : undefined) as never);
  return { status: response.status, body: await response.json() };
}

describe("recruitment (database)", () => {
  let t: TestDb;
  let db: PrismaClient;
  let today: Date;
  const days = (n: number) => iso(new Date(today.getTime() + n * 86400000));
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

  const raise = (who: Who, body: Record<string, unknown>) => call(who, raiseRoute as Route, "POST", "/api/recruitment/requisitions", body);
  const reqAction = (who: Who, id: string, body: Record<string, unknown>) => call(who, requisitionAction as Route, "POST", `/api/recruitment/requisitions/${id}`, body, id);
  const openPosition = (who: Who, body: Record<string, unknown>) => call(who, createOpeningRoute as Route, "POST", "/api/recruitment/openings", body);
  const addCandidate = (who: Who, body: Record<string, unknown>) => call(who, addApplicationRoute as Route, "POST", "/api/recruitment/applications", body);
  const move = (who: Who, id: string, stage: string, reason?: string) => call(who, applicationAction as Route, "POST", `/api/recruitment/applications/${id}`, { action: "move", stage, reason }, id);
  const makeOffer = (who: Who, body: Record<string, unknown>) => call(who, createOfferRoute as Route, "POST", "/api/recruitment/offers", body);
  const offerAct = (who: Who, id: string, body: Record<string, unknown>) => call(who, offerActionRoute as Route, "POST", `/api/recruitment/offers/${id}`, body, id);
  const convert = (who: Who, id: string, body: Record<string, unknown>) => call(who, convertRoute as Route, "POST", `/api/recruitment/offers/${id}/convert`, body, id);

  const note = "Line two needs another operator for the new shift";

  beforeAll(async () => {
    t = await startTestDb("recruitment");
    db = t.db;
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Acme Forge", code: "C" } });
    await db.company.create({ data: { id: "c2", name: "Other Co", code: "C2" } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }, { id: "plant-x", companyId: "c2", name: "Elsewhere" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hr-b", "HR"), user("u-mgr", "MANAGER"), user("u-mgr2", "MANAGER"), user("u-emp", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr-b", locationId: "plant-b" } });
    await db.department.createMany({ data: [{ id: "dept-prod", companyId: "c", name: "Production", code: "PROD", locationId: "plant-a" }, { id: "dept-b", companyId: "c", name: "Stores B", code: "STB", locationId: "plant-b" }] });
    await db.designation.createMany({ data: [{ id: "d-op", companyId: "c", title: "Operator" }, { id: "d-x", companyId: "c2", title: "Foreign" }] });
    await db.salaryStructure.create({ data: { id: "s-staff", companyId: "c", name: "Staff", componentsJson: [{ code: "HRA", name: "HRA", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 }], isDefault: true } });
    const employee = (id: string, userId: string | null, managerId: string | null, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId, locationId: "plant-a", departmentId: "dept-prod", designationId: "d-op", ...extra });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", null) });
    await db.employee.createMany({ data: [
      employee("e-hr", "u-hr", null), employee("e-mgr2", "u-mgr2", null), employee("e-1", "u-emp", "e-mgr"),
      employee("e-left", null, "e-mgr", { status: "EXITED", dateOfLeaving: new Date("2026-06-30") }),
      employee("e-other", null, null, { status: "EXITED", dateOfLeaving: new Date("2026-06-30") }),
    ] });
    today = await companyDay("c", db);
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  let replacementId = "";
  let newPositionId = "";

  it("requires a reason, a real explanation and a departing employee for a replacement", async () => {
    const base = { title: "CNC operator", headcount: 1, locationId: "plant-a" };
    const missing = await raise(MGR, { ...base, reasonNote: note });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/reason/i);
    expect((await raise(MGR, { ...base, reason: "NEW_POSITION", reasonNote: "short" })).status).toBe(400);
    expect((await raise(MGR, { ...base, reason: "BOGUS", reasonNote: note })).status).toBe(400);
    const noEmployee = await raise(MGR, { ...base, reason: "REPLACEMENT", reasonNote: note });
    expect(noEmployee.status).toBe(400);
    expect(noEmployee.body.error).toMatch(/employee being replaced/);
    // e-1 is still working: not a replacement.
    expect((await raise(MGR, { ...base, reason: "REPLACEMENT", reasonNote: note, replacesEmployeeId: "e-1" })).status).toBe(409);
    // e-other left but is not in the manager's team.
    expect((await raise(MGR, { ...base, reason: "REPLACEMENT", reasonNote: note, replacesEmployeeId: "e-other" })).status).toBe(404);
    expect((await raise(MGR, { ...base, reason: "REPLACEMENT", reasonNote: note, replacesEmployeeId: "e-left", headcount: 2 })).status).toBe(400);
    expect((await raise(MGR, { ...base, reason: "NEW_POSITION", reasonNote: note, budgetMonthlyMin: 30000, budgetMonthlyMax: 20000 })).status).toBe(400);
    // Employees cannot raise requisitions by default.
    expect((await raise(EMP, { ...base, reason: "NEW_POSITION", reasonNote: note })).status).toBe(403);
  });

  it("validates the plant, department and designation against the company and the raiser's plants", async () => {
    const base = { title: "Store keeper", headcount: 1, reason: "NEW_POSITION", reasonNote: note };
    // A manager without plant rows works at their own plant.
    expect((await raise(MGR, { ...base, locationId: "plant-b" })).status).toBe(403);
    expect((await raise(MGR, { ...base, locationId: "plant-x" })).status).toBe(404);
    expect((await raise(MGR, { ...base, locationId: "plant-a", designationId: "d-x" })).status).toBe(404);
    const wrongPlant = await raise(HR, { ...base, locationId: "plant-a", departmentId: "dept-b" });
    expect(wrongPlant.status).toBe(400);
    expect(wrongPlant.body.error).toMatch(/another plant/);
    // A plant-limited HR user must name one of their plants.
    expect((await raise(HR_B, base)).status).toBe(400);
    expect((await raise(HR_B, { ...base, locationId: "plant-a" })).status).toBe(403);
  });

  it("sends a replacement for approval with the yearly budget as the amount and no figures in the title", async () => {
    const created = await raise(MGR, { title: "CNC operator", headcount: 1, reason: "REPLACEMENT", reasonNote: note, replacesEmployeeId: "e-left", budgetMonthlyMin: 18000, budgetMonthlyMax: 22000 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.requisition.status).toBe("PENDING");
    replacementId = created.body.requisition.id;
    const row = await db.jobRequisition.findUniqueOrThrow({ where: { id: replacementId } });
    // Placement defaults to the departing employee's.
    expect([row.locationId, row.departmentId, row.designationId, row.requestedById]).toEqual(["plant-a", "dept-prod", "d-op", "u-mgr"]);
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
    expect(approval).toMatchObject({ module: "RECRUITMENT_REQUISITION", entityType: "JobRequisition", entityId: replacementId, status: "PENDING", locationId: "plant-a" });
    expect(Number(approval.amount)).toBe(22000 * 12);
    expect(approval.title).not.toMatch(/22000|18000/);

    // The same leaver cannot be replaced twice.
    const twice = await raise(HR, { title: "CNC operator", headcount: 1, reason: "REPLACEMENT", reasonNote: note, replacesEmployeeId: "e-left" });
    expect(twice.status).toBe(409);
  });

  it("keeps drafts until the raiser submits them, and shows budgets only to HR and the raiser", async () => {
    const draft = await raise(MGR, { title: "Machine operator", headcount: 2, reason: "EXPANSION", reasonNote: note, locationId: "plant-a", departmentId: "dept-prod", designationId: "d-op", budgetMonthlyMax: 20000, submit: false });
    expect(draft.status).toBe(201);
    expect(draft.body.requisition.status).toBe("DRAFT");
    newPositionId = draft.body.requisition.id;
    expect((await reqAction(HR, newPositionId, { action: "submit" })).status).toBe(403);
    const submitted = await reqAction(MGR, newPositionId, { action: "submit" });
    expect(submitted.status).toBe(200);
    expect(submitted.body.requisition.status).toBe("PENDING");

    const mine = await call(MGR, listRequisitions as Route, "GET", "/api/recruitment/requisitions");
    expect(mine.status).toBe(200);
    expect(mine.body.requisitions.map((r: { id: string }) => r.id).sort()).toEqual([newPositionId, replacementId].sort());
    expect(mine.body.requisitions.find((r: { id: string }) => r.id === newPositionId).budgetMonthlyMax).toBe(20000);
    expect(mine.body.options.replaceable.map((e: { id: string }) => e.id)).toEqual(["e-left"]);
    // Another manager sees none of them.
    const other = await call(MGR2, listRequisitions as Route, "GET", "/api/recruitment/requisitions");
    expect(other.body.requisitions).toHaveLength(0);
    expect((await call(MGR2, requisitionDetail as Route, "GET", `/api/recruitment/requisitions/${newPositionId}`, undefined, newPositionId)).status).toBe(404);
    // HR limited to plant B does not see plant A's requisitions.
    const plantB = await call(HR_B, listRequisitions as Route, "GET", "/api/recruitment/requisitions");
    expect(plantB.body.requisitions).toHaveLength(0);
  });

  it("opens positions only against an approved requisition and within its headcount", async () => {
    const pending = await openPosition(HR, { requisitionId: newPositionId, openings: 1 });
    expect(pending.status).toBe(409);
    expect(pending.body.error).toMatch(/approved requisition/);

    const row = await db.jobRequisition.findUniqueOrThrow({ where: { id: newPositionId } });
    // The raiser can never approve their own requisition.
    await expect(decide(MGR, row.approvalRequestId!, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(HR, row.approvalRequestId!, "APPROVE");
    expect((await db.jobRequisition.findUniqueOrThrow({ where: { id: newPositionId } })).status).toBe("APPROVED");
    const replacement = await db.jobRequisition.findUniqueOrThrow({ where: { id: replacementId } });
    await decide(ADMIN, replacement.approvalRequestId!, "APPROVE");

    expect((await openPosition(MGR, { requisitionId: newPositionId, openings: 1 })).status).toBe(403);
    expect((await openPosition(HR_B, { requisitionId: newPositionId, openings: 1 })).status).toBe(404);
    const tooMany = await openPosition(HR, { requisitionId: newPositionId, openings: 3 });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error).toMatch(/Only 2 positions/);
    const first = await openPosition(HR, { requisitionId: newPositionId, openings: 1, title: "Machine operator - A shift" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.opening).toMatchObject({ locationId: "plant-a", requisitionId: newPositionId, openings: 1, isOpen: true });
    const second = await openPosition(HR, { requisitionId: newPositionId, openings: 1, title: "Machine operator - B shift" });
    expect(second.status).toBe(201);
    expect((await openPosition(HR, { requisitionId: newPositionId, openings: 1 })).status).toBe(409);

    // Closing frees the position; reopening checks the headcount again.
    const closed = await call(HR, patchOpening as Route, "PATCH", "/api/recruitment/openings", { id: second.body.opening.id, action: "close" });
    expect(closed.body.opening.isOpen).toBe(false);
    const third = await openPosition(HR, { requisitionId: newPositionId, openings: 1, title: "Machine operator - C shift" });
    expect(third.status).toBe(201);
    expect((await call(HR, patchOpening as Route, "PATCH", "/api/recruitment/openings", { id: second.body.opening.id, action: "reopen" })).status).toBe(409);
    await call(HR, patchOpening as Route, "PATCH", "/api/recruitment/openings", { id: third.body.opening.id, action: "close" });
    expect((await call(HR, patchOpening as Route, "PATCH", "/api/recruitment/openings", { id: second.body.opening.id, action: "reopen" })).status).toBe(200);

    const managerView = await call(MGR, listOpenings as Route, "GET", "/api/recruitment/openings");
    expect(managerView.body.openings.map((o: { id: string }) => o.id).sort()).toEqual([first.body.opening.id, second.body.opening.id].sort());
    expect((await call(MGR2, listOpenings as Route, "GET", "/api/recruitment/openings")).body.openings).toHaveLength(0);
  });

  let openingA = "";
  let openingB = "";
  let asha = "";
  let ravi = "";

  it("adds candidates once per opening and hides their CTC from managers", async () => {
    const openings = await db.jobOpening.findMany({ where: { requisitionId: newPositionId, isOpen: true }, orderBy: { title: "asc" } });
    [openingA, openingB] = openings.map((o) => o.id);
    const added = await addCandidate(HR, { openingId: openingA, candidateName: "Asha Rao", email: "Asha.Rao@example.test", phone: "+91 98765-43210", source: "Referral", currentCtc: 240000, expectedCtc: 300000, noticeDays: 30 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    asha = added.body.application.id;
    expect((await db.jobApplication.findUniqueOrThrow({ where: { id: asha } })).companyId).toBe("c");
    const sameEmail = await addCandidate(HR, { openingId: openingA, candidateName: "A. Rao", email: "asha.rao@EXAMPLE.test" });
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.error).toMatch(/already applied/);
    expect((await addCandidate(HR, { openingId: openingA, candidateName: "Someone", email: "someone@example.test", phone: "9876543210" })).status).toBe(409);
    // Another opening is a separate application.
    expect((await addCandidate(HR, { openingId: openingB, candidateName: "Asha Rao", email: "asha.rao@example.test" })).status).toBe(201);
    expect((await addCandidate(MGR, { openingId: openingA, candidateName: "Ravi", email: "ravi@example.test" })).status).toBe(403);
    expect((await addCandidate(HR, { openingId: openingA, candidateName: "Ravi", email: "ravi@example.test", resumeUrl: "javascript:alert(1)" })).status).toBe(400);
    const second = await addCandidate(HR, { openingId: openingA, candidateName: "Ravi Kumar", email: "ravi@example.test", resumeUrl: "https://files.example.test/ravi.pdf" });
    ravi = second.body.application.id;

    const hrView = await call(HR, listApplications as Route, "GET", `/api/recruitment/applications?openingId=${openingA}`);
    expect(hrView.body.applications.find((a: { id: string }) => a.id === asha)).toMatchObject({ currentCtc: 240000, expectedCtc: 300000, stage: "APPLIED" });
    const managerView = await call(MGR, listApplications as Route, "GET", `/api/recruitment/applications?openingId=${openingA}`);
    expect(managerView.status).toBe(200);
    expect(managerView.body.applications).toHaveLength(2);
    expect(managerView.body.applications.every((a: { currentCtc: unknown; expectedCtc: unknown }) => a.currentCtc === null && a.expectedCtc === null)).toBe(true);
    expect((await call(MGR2, listApplications as Route, "GET", "/api/recruitment/applications")).body.applications).toHaveLength(0);
    expect((await call(MGR2, applicationDetail as Route, "GET", `/api/recruitment/applications/${asha}`, undefined, asha)).status).toBe(404);
    expect((await call(MGR, editApplication as Route, "PATCH", `/api/recruitment/applications/${asha}`, { notes: "x" }, asha)).status).toBe(403);
    expect((await call(HR, editApplication as Route, "PATCH", `/api/recruitment/applications/${ravi}`, { email: "asha.rao@example.test" }, ravi)).status).toBe(409);
  });

  it("moves candidates only along allowed stages and needs a reason to reject", async () => {
    expect((await move(HR, asha, "HIRED")).status).toBe(409);
    expect((await move(HR, asha, "OFFER")).status).toBe(409);
    expect((await move(MGR, asha, "SCREENING")).status).toBe(403);
    expect((await move(HR, asha, "SCREENING")).body.application.stage).toBe("SCREENING");
    expect((await move(HR, asha, "APPLIED")).status).toBe(409);
    const noReason = await move(HR, ravi, "REJECTED");
    expect(noReason.status).toBe(400);
    const rejected = await move(HR, ravi, "REJECTED", "Not enough machine experience");
    expect(rejected.body.application).toMatchObject({ stage: "REJECTED", rejectReason: "Not enough machine experience" });
    expect((await move(HR, ravi, "APPLIED")).body.application).toMatchObject({ stage: "APPLIED", rejectReason: null });
  });

  let interviewId = "";

  it("schedules rounds and takes feedback from the interviewer or HR only", async () => {
    // An offer needs the interview stage first.
    expect((await makeOffer(HR, { applicationId: asha, basicMonthly: 15000, ctcAnnual: 240000, joiningDate: days(30), expiresOn: days(10) })).status).toBe(409);
    expect((await call(HR, scheduleRoute as Route, "POST", "/api/recruitment/interviews", { applicationId: asha, scheduledAt: new Date(Date.now() + 86400000).toISOString(), interviewerUserId: "u-emp" })).status).toBe(400);
    const scheduled = await call(HR, scheduleRoute as Route, "POST", "/api/recruitment/interviews", { applicationId: asha, scheduledAt: new Date(Date.now() + 86400000).toISOString(), mode: "IN_PERSON", interviewerUserId: "u-mgr2" });
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(201);
    interviewId = scheduled.body.interview.id;
    expect(scheduled.body.interview.round).toBe(1);
    expect((await db.jobApplication.findUniqueOrThrow({ where: { id: asha } })).stage).toBe("INTERVIEW");
    expect(await db.notification.count({ where: { userId: "u-mgr2", title: { contains: "Interview assigned" } } })).toBe(1);

    const assigned = await call(MGR2, listInterviews as Route, "GET", "/api/recruitment/interviews?mine=1");
    expect(assigned.body.interviews.map((i: { id: string }) => i.id)).toEqual([interviewId]);
    expect(assigned.body.interviews[0].canFeedback).toBe(true);
    // The interviewer sees the candidate (without pay) through the assignment.
    const detail = await call(MGR2, applicationDetail as Route, "GET", `/api/recruitment/applications/${asha}`, undefined, asha);
    expect(detail.status).toBe(200);
    expect(detail.body.application.expectedCtc).toBeNull();
    expect(detail.body.offers).toEqual([]);

    expect((await call(MGR, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, result: "PASS", feedback: "Good" })).status).toBe(403);
    expect((await call(MGR2, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, scheduledAt: new Date().toISOString() })).status).toBe(403);
    expect((await call(MGR2, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, result: "PASS" })).status).toBe(400);
    expect((await call(MGR2, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, result: "PASS", rating: 6, feedback: "Strong on setup" })).status).toBe(400);
    const feedback = await call(MGR2, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, result: "PASS", rating: 4, feedback: "Strong on machine setup" });
    expect(feedback.status).toBe(200);
    expect(feedback.body.interview).toMatchObject({ result: "PASS", rating: 4 });
    expect((await call(HR, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, scheduledAt: new Date().toISOString() })).status).toBe(409);
    expect((await call(HR, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: interviewId, action: "cancel" })).status).toBe(409);
  });

  it("cancels pending rounds when a candidate is rejected and refuses feedback afterwards (A14)", async () => {
    const at = new Date(Date.now() + 2 * 86400000).toISOString();
    const first = await call(HR, scheduleRoute as Route, "POST", "/api/recruitment/interviews", { applicationId: ravi, scheduledAt: at, mode: "IN_PERSON", interviewerUserId: "u-mgr2" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect((await call(MGR2, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: first.body.interview.id, result: "PASS", rating: 3, feedback: "Fine on basics" })).status).toBe(200);
    const second = await call(HR, scheduleRoute as Route, "POST", "/api/recruitment/interviews", { applicationId: ravi, scheduledAt: at, mode: "IN_PERSON", interviewerUserId: "u-mgr2" });
    expect(second.status).toBe(201);
    expect((await move(HR, ravi, "REJECTED", "Position filled internally")).body.application.stage).toBe("REJECTED");
    // The pending round is gone and its interviewer told; the finished round stays as history.
    expect(await db.interview.count({ where: { id: second.body.interview.id } })).toBe(0);
    expect(await db.interview.count({ where: { id: first.body.interview.id } })).toBe(1);
    expect(await db.notification.count({ where: { userId: "u-mgr2", title: { contains: "candidate was rejected" } } })).toBe(1);
    const mine = await call(MGR2, listInterviews as Route, "GET", "/api/recruitment/interviews?mine=1");
    const kept = mine.body.interviews.find((i: { id: string }) => i.id === first.body.interview.id);
    expect(kept).toMatchObject({ canFeedback: false, canReschedule: false });
    const detail = await call(HR, applicationDetail as Route, "GET", `/api/recruitment/applications/${ravi}`, undefined, ravi);
    expect(detail.body.interviews.every((i: { canFeedback: boolean }) => !i.canFeedback)).toBe(true);
    expect((await call(HR, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: first.body.interview.id, result: "FAIL", rating: 2, feedback: "Changed my mind" })).status).toBe(409);
    expect((await call(HR, patchInterview as Route, "PATCH", "/api/recruitment/interviews", { id: first.body.interview.id, scheduledAt: at })).status).toBe(409);
  });

  let offerId = "";

  it("makes one live offer per candidate and sends it for approval", async () => {
    const base = { applicationId: asha, basicMonthly: 15000, ctcAnnual: 240000, joiningDate: days(30), expiresOn: days(10) };
    expect((await makeOffer(MGR, base)).status).toBe(403);
    expect((await makeOffer(HR, { ...base, ctcAnnual: 100000 })).status).toBe(400);
    expect((await makeOffer(HR, { ...base, expiresOn: days(40) })).status).toBe(400);
    expect((await makeOffer(HR, { ...base, joiningDate: days(-1) })).status).toBe(400);
    expect((await makeOffer(HR, { ...base, locationId: "plant-b" })).status).toBe(400); // dept-prod is plant A's
    const created = await makeOffer(HR, base);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    offerId = created.body.offer.id;
    expect(created.body.offer.status).toBe("PENDING");
    const offer = await db.offer.findUniqueOrThrow({ where: { id: offerId } });
    expect([offer.designationId, offer.departmentId, offer.locationId]).toEqual(["d-op", "dept-prod", "plant-a"]);
    expect((await db.jobApplication.findUniqueOrThrow({ where: { id: asha } })).stage).toBe("OFFER");
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: offer.approvalRequestId! } });
    expect(approval).toMatchObject({ module: "OFFER", entityType: "Offer", entityId: offerId });
    expect(Number(approval.amount)).toBe(240000);
    expect(approval.title).not.toMatch(/240000|15000/);

    const duplicate = await makeOffer(HR, base);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toMatch(/live offer/);
    // The partial unique index backs the check.
    await expect(db.offer.create({ data: { companyId: "c", applicationId: asha, basicMonthly: 1, ctcAnnual: 12, joiningDate: today, expiresOn: today, createdById: "u-hr" } }))
      .rejects.toMatchObject({ code: "P2002" });
    // A candidate with a live offer stays put.
    expect((await move(HR, asha, "REJECTED", "Changed our mind")).status).toBe(409);

    // Offers (with pay) are not visible to managers.
    expect((await call(MGR, listOffers as Route, "GET", "/api/recruitment/offers")).status).toBe(403);
    const hrList = await call(HR, listOffers as Route, "GET", "/api/recruitment/offers");
    expect(hrList.body.offers[0]).toMatchObject({ id: offerId, ctcAnnual: 240000, basicMonthly: 15000, status: "PENDING" });
  });

  it("issues the offer letter on approval", async () => {
    // Not yet approved: cannot be sent or accepted.
    expect((await offerAct(HR, offerId, { action: "accept" })).status).toBe(409);
    const offer = await db.offer.findUniqueOrThrow({ where: { id: offerId } });
    await decide(ADMIN, offer.approvalRequestId!, "APPROVE");
    const approved = await db.offer.findUniqueOrThrow({ where: { id: offerId } });
    expect(approved.status).toBe("APPROVED");
    const letter = await db.issuedLetter.findUniqueOrThrow({ where: { id: approved.letterId! } });
    expect(letter).toMatchObject({ kind: "OFFER", entityType: "Offer", entityId: offerId, templateId: null, issuedById: "u-admin" });
    expect(letter.refNo).toBe(`OFFER/${today.getUTCFullYear()}/0001`);
    expect(letter.body).toContain("Dear Asha Rao");
    expect(letter.body).toContain("Operator (Production) at Plant A, Acme Forge");
    expect(letter.body).toContain("INR 2,40,000.00");
    expect(letter.body).toContain(`Your date of joining will be ${days(30)}`);

    const detail = await call(HR, offerDetail as Route, "GET", `/api/recruitment/offers/${offerId}`, undefined, offerId);
    expect(detail.body.letters).toHaveLength(1);
    expect(detail.body.offer.actions).toEqual(["send", "accept", "decline", "withdraw"]);
  });

  it("marks the offer sent (optionally reissuing from a template) and accepted", async () => {
    const template = await db.letterTemplate.create({ data: { companyId: "c", kind: "OFFER", name: "Plant offer", subject: "Offer {{refNo}}", body: "Dear {{firstName}}, join {{companyName}} as {{designation}} on {{joiningDate}}. CTC {{ctcAnnual}}.", createdById: "u-hr" } });
    const sent = await offerAct(HR, offerId, { action: "send", templateId: template.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.offer.status).toBe("SENT");
    const reissued = await db.issuedLetter.findUniqueOrThrow({ where: { id: sent.body.offer.letterId } });
    expect(reissued.templateId).toBe(template.id);
    expect(reissued.body).toBe(`Dear Asha, join Acme Forge as Operator on ${days(30)}. CTC 2,40,000.00.`);
    expect((await offerAct(HR, offerId, { action: "decline", reason: "" })).status).toBe(400);
    const accepted = await offerAct(HR, offerId, { action: "accept" });
    expect(accepted.body.offer.status).toBe("ACCEPTED");
  });

  let employeeId = "";

  it("converts only an accepted offer into the employee and fills the requisition", async () => {
    const body = { employeeCode: "emp-new-1", firstName: "Asha", lastName: "Rao", email: "asha.rao@example.test" };
    expect((await convert(MGR, offerId, body)).status).toBe(403);
    expect((await convert(HR, offerId, { ...body, employeeCode: "E-1" })).status).toBe(409);
    const done = await convert(HR, offerId, body);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.temporaryPassword).toMatch(/^Np!/);
    employeeId = done.body.employee.id;
    expect(done.body.employee.employeeCode).toBe("EMP-NEW-1");

    const employee = await db.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { user: true, salary: true } });
    expect([employee.locationId, employee.departmentId, employee.designationId, Number(employee.baseSalary), iso(employee.dateOfJoining)]).toEqual(["plant-a", "dept-prod", "d-op", 15000, days(30)]);
    expect(employee.user).toMatchObject({ role: "EMPLOYEE", mustChangePassword: true, email: "asha.rao@example.test" });
    expect([employee.salary?.structureId, Number(employee.salary?.basicAmount)]).toEqual(["s-staff", 15000]);
    expect(await db.employeeStatusHistory.count({ where: { employeeId, reason: "Joined" } })).toBe(1);
    expect(await db.auditLog.count({ where: { entityId: employeeId, action: "EMPLOYEE_CREATED" } })).toBe(1);

    const offer = await db.offer.findUniqueOrThrow({ where: { id: offerId } });
    expect([offer.status, offer.employeeId]).toEqual(["CONVERTED", employeeId]);
    expect(await db.jobApplication.findUniqueOrThrow({ where: { id: asha } })).toMatchObject({ stage: "HIRED", employeeId });
    const requisition = await db.jobRequisition.findUniqueOrThrow({ where: { id: newPositionId } });
    expect([requisition.filledCount, requisition.status]).toEqual([1, "APPROVED"]);
    expect(await db.jobOpening.findUniqueOrThrow({ where: { id: openingA } })).toMatchObject({ openings: 0, isOpen: false });
    expect(await db.issuedLetter.count({ where: { entityType: "Offer", entityId: offerId, employeeId } })).toBe(2);
    expect(await db.notification.count({ where: { userId: "u-mgr", title: { contains: "Position filled" } } })).toBe(1);

    expect((await convert(HR, offerId, { ...body, employeeCode: "EMP-NEW-2" })).status).toBe(409);
  });

  it("fills the requisition with the last hire", async () => {
    const candidate = await addCandidate(HR, { openingId: openingB, candidateName: "Meena Iyer", email: "meena@example.test" });
    const id = candidate.body.application.id;
    await call(HR, scheduleRoute as Route, "POST", "/api/recruitment/interviews", { applicationId: id, scheduledAt: new Date().toISOString() });
    const offer = await makeOffer(HR, { applicationId: id, basicMonthly: 16000, ctcAnnual: 250000, joiningDate: days(20), expiresOn: days(5), submit: false });
    expect(offer.body.offer.status).toBe("DRAFT");
    expect((await offerAct(HR, offer.body.offer.id, { action: "submit" })).body.offer.status).toBe("PENDING");
    await decide(ADMIN, (await db.offer.findUniqueOrThrow({ where: { id: offer.body.offer.id } })).approvalRequestId!, "APPROVE");
    // The company template is used now (most recently updated active OFFER template).
    const approved = await db.offer.findUniqueOrThrow({ where: { id: offer.body.offer.id } });
    expect((await db.issuedLetter.findUniqueOrThrow({ where: { id: approved.letterId! } })).body).toContain("Dear Meena");
    await offerAct(HR, offer.body.offer.id, { action: "accept" });
    const done = await convert(HR, offer.body.offer.id, { employeeCode: "EMP-NEW-2", firstName: "Meena", lastName: "Iyer", email: "meena@example.test", createLogin: false });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.temporaryPassword).toBeUndefined();
    // The round still pending at hiring is cancelled, not left open on the hired candidate.
    expect(await db.interview.count({ where: { applicationId: id, result: "PENDING" } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "INTERVIEW_CANCELLED", metaJson: { path: "$.applicationId", equals: id } } })).toBe(1);
    const requisition = await db.jobRequisition.findUniqueOrThrow({ where: { id: newPositionId } });
    expect([requisition.filledCount, requisition.status]).toEqual([2, "FILLED"]);
    expect(await db.jobOpening.count({ where: { requisitionId: newPositionId, isOpen: true } })).toBe(0);
    expect((await openPosition(HR, { requisitionId: newPositionId, openings: 1 })).status).toBe(409);
  });

  it("expires lapsed offers on read, records declines and refuses closing with live offers", async () => {
    const opening = await openPosition(HR, { requisitionId: replacementId, openings: 1 });
    expect(opening.status).toBe(201);
    const a = await addCandidate(HR, { openingId: opening.body.opening.id, candidateName: "Kiran Patil", email: "kiran@example.test" });
    const b = await addCandidate(HR, { openingId: opening.body.opening.id, candidateName: "Sunil Shah", email: "sunil@example.test" });
    for (const id of [a.body.application.id, b.body.application.id]) await move(HR, id, "INTERVIEW");
    const lapsing = await makeOffer(HR, { applicationId: a.body.application.id, basicMonthly: 15000, ctcAnnual: 200000, joiningDate: days(20), expiresOn: days(2) });
    await decide(ADMIN, (await db.offer.findUniqueOrThrow({ where: { id: lapsing.body.offer.id } })).approvalRequestId!, "APPROVE");
    // Push the expiry into the past, as if time had passed.
    await db.offer.update({ where: { id: lapsing.body.offer.id }, data: { expiresOn: new Date(today.getTime() - 86400000) } });
    const list = await call(HR, listOffers as Route, "GET", "/api/recruitment/offers");
    expect(list.body.offers.find((o: { id: string }) => o.id === lapsing.body.offer.id).status).toBe("EXPIRED");
    expect((await offerAct(HR, lapsing.body.offer.id, { action: "accept" })).status).toBe(409);
    // Expired is not live: a new offer may be made.
    expect((await makeOffer(HR, { applicationId: a.body.application.id, basicMonthly: 15000, ctcAnnual: 200000, joiningDate: days(20), expiresOn: days(5), submit: false })).status).toBe(201);

    const declining = await makeOffer(HR, { applicationId: b.body.application.id, basicMonthly: 15000, ctcAnnual: 200000, joiningDate: days(20), expiresOn: days(5) });
    await decide(ADMIN, (await db.offer.findUniqueOrThrow({ where: { id: declining.body.offer.id } })).approvalRequestId!, "APPROVE");
    const declined = await offerAct(HR, declining.body.offer.id, { action: "decline", reason: "Took another job" });
    expect(declined.body.offer.status).toBe("DECLINED");
    expect((await db.offer.findUniqueOrThrow({ where: { id: declining.body.offer.id } })).declineReason).toBe("Took another job");

    // A draft offer is still live: the requisition cannot be closed under it.
    const close = await reqAction(HR, replacementId, { action: "close", reason: "Position no longer needed" });
    expect(close.status).toBe(409);
    expect(close.body.error).toMatch(/live offer/);
  });

  it("rejects and cancels requisitions through the approval engine", async () => {
    const rejected = await raise(MGR, { title: "Helper", headcount: 1, reason: "TEMPORARY", reasonNote: "Seasonal peak in dispatch for two months", locationId: "plant-a" });
    const row = await db.jobRequisition.findUniqueOrThrow({ where: { id: rejected.body.requisition.id } });
    await decide(HR, row.approvalRequestId!, "REJECT", "Use overtime for the peak");
    expect((await db.jobRequisition.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("REJECTED");
    expect((await openPosition(HR, { requisitionId: row.id, openings: 1 })).status).toBe(409);

    const pending = await raise(MGR, { title: "Helper", headcount: 1, reason: "OTHER", reasonNote: "Cover for a long medical leave", locationId: "plant-a" });
    // Only the raiser (or an administrator) withdraws a pending requisition.
    expect((await reqAction(HR, pending.body.requisition.id, { action: "cancel", reason: "Not needed" })).status).toBe(403);
    const cancelled = await reqAction(MGR, pending.body.requisition.id, { action: "cancel", reason: "Leave was cut short" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.requisition.status).toBe("CANCELLED");
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.body.requisition.approvalRequestId } });
    expect(approval.status).toBe("CANCELLED");
    await expect(db.$transaction((tx) => cancelApproval(tx, { requestId: approval.id, session: sessionOf(MGR), reason: "again" }))).rejects.toMatchObject({ status: 409 });
  });
});
