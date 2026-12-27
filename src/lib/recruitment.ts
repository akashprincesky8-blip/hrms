import type { InterviewResult, OfferStatus, PermissionScope, Prisma, RequisitionReason, RequisitionStatus, Role } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { notifyUsers } from "./notify";
import { companyDay } from "./lifecycle";
import { permissionScope, scopeAtLeast } from "./permissions";
import { plantIdsFor } from "./plant-scope";
import { lockKey } from "./db-lock";

/**
 * Recruitment: requisition -> opening -> candidates (applications) ->
 * interviews -> offer -> employee.
 *
 *   JobRequisition  raised by a manager (TEAM) or HR with a mandatory reason;
 *                   RECRUITMENT_REQUISITION approval (src/lib/handlers/requisition.ts)
 *   JobOpening      only against an APPROVED requisition; the positions of its
 *                   open openings never exceed the requisition's remaining
 *                   headcount (headcount - filledCount). A hire takes one
 *                   position off its opening.
 *   JobApplication  one per candidate per opening (deduplicated by email and
 *                   phone), moved through STAGE_TRANSITIONS. OFFER and HIRED
 *                   are reached only through an offer and its conversion.
 *   Interview       rounds, with feedback/rating/result by the interviewer or HR.
 *   Offer           OFFER approval, letter on approval, then SENT / ACCEPTED /
 *                   DECLINED / WITHDRAWN / EXPIRED; an ACCEPTED offer converts
 *                   into the employee (src/lib/handlers/offer.ts).
 *
 * Visibility: recruitment.view at PLANT/COMPANY (or recruitment.manage) sees
 * the plants the user may access; narrower scopes (managers) see only the
 * requisitions they raised, the openings and candidates of those, and the
 * interviews assigned to them. Salary figures (budgets, current/expected CTC,
 * offer pay) are shown only to recruitment.manage; offers also to
 * recruitment.offer.approve; a requester always sees their own budget.
 */

type Tx = Prisma.TransactionClient;

export type RecruitSession = { sub: string; role: Role; companyId: string; employeeId?: string | null };

export const REQUISITION_ENTITY = "JobRequisition";
export const OFFER_ENTITY = "Offer";
export const RECRUITMENT_LINK = "/recruitment";

export const REASONS = ["REPLACEMENT", "NEW_POSITION", "EXPANSION", "TEMPORARY", "OTHER"] as const satisfies readonly RequisitionReason[];
export const REASON_LABELS: Record<RequisitionReason, string> = {
  REPLACEMENT: "Replacement", NEW_POSITION: "New position", EXPANSION: "Expansion", TEMPORARY: "Temporary need", OTHER: "Other",
};
export const REQUISITION_STATUS_LABELS: Record<RequisitionStatus, string> = {
  DRAFT: "Draft", PENDING: "Pending approval", APPROVED: "Approved", REJECTED: "Rejected", CANCELLED: "Cancelled", FILLED: "Filled", CLOSED: "Closed",
};
/** Requisitions that still count against the employee they replace. */
export const LIVE_REQUISITION: RequisitionStatus[] = ["DRAFT", "PENDING", "APPROVED", "FILLED"];

export const STAGES = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER", "HIRED", "REJECTED"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABELS: Record<Stage, string> = {
  APPLIED: "Applied", SCREENING: "Screening", INTERVIEW: "Interview", OFFER: "Offer", HIRED: "Hired", REJECTED: "Rejected",
};
/**
 * Moves HR may make by hand. OFFER is entered by making an offer and HIRED by
 * converting an accepted offer, never directly.
 */
export const STAGE_TRANSITIONS: Record<Stage, Stage[]> = {
  APPLIED: ["SCREENING", "INTERVIEW", "REJECTED"],
  SCREENING: ["INTERVIEW", "REJECTED"],
  INTERVIEW: ["SCREENING", "REJECTED"],
  OFFER: ["INTERVIEW", "REJECTED"],
  HIRED: [],
  REJECTED: ["APPLIED"],
};

export function isStage(value: unknown): value is Stage {
  return typeof value === "string" && (STAGES as readonly string[]).includes(value);
}

/** Why `from -> to` is not allowed, or null. */
export function stageMoveProblem(from: string, to: Stage): string | null {
  if (!isStage(from)) return "This candidate is in an unknown stage";
  if (from === to) return `The candidate is already in ${STAGE_LABELS[to]}`;
  if (to === "OFFER") return "Make an offer to move a candidate to the offer stage";
  if (to === "HIRED") return "Convert the accepted offer to hire the candidate";
  if (from === "HIRED") return "A hired candidate cannot be moved";
  if (!STAGE_TRANSITIONS[from].includes(to)) return `A candidate cannot move from ${STAGE_LABELS[from]} to ${STAGE_LABELS[to]}`;
  return null;
}

/** Offer statuses covered by the one-live-offer-per-application index. */
export const LIVE_OFFER: OfferStatus[] = ["DRAFT", "PENDING", "APPROVED", "SENT", "ACCEPTED"];
export const OFFER_STATUS_LABELS: Record<OfferStatus, string> = {
  DRAFT: "Draft", PENDING: "Pending approval", APPROVED: "Approved", REJECTED: "Rejected", SENT: "Sent", ACCEPTED: "Accepted",
  DECLINED: "Declined", WITHDRAWN: "Withdrawn", EXPIRED: "Expired", CONVERTED: "Joined",
};

export const INTERVIEW_MODES = ["IN_PERSON", "VIDEO", "PHONE"] as const;
export const INTERVIEW_RESULTS = ["PENDING", "PASS", "FAIL", "HOLD", "NO_SHOW"] as const satisfies readonly InterviewResult[];

export const round2 = (value: number) => Math.round(value * 100) / 100;
export const iso = (date: Date) => date.toISOString().slice(0, 10);
export const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value.toString()));

/** Digits used to compare phone numbers ("+91 98765-43210" == "9876543210"). */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 6 ? digits.slice(-10) : null;
}

/** Approval amount of a requisition: yearly cost of the budget maximum for every position. */
export function requisitionAmount(budgetMonthlyMax: number | null | undefined, headcount: number): number | null {
  return budgetMonthlyMax == null ? null : round2(budgetMonthlyMax * 12 * headcount);
}

/** Positions still to be filled. */
export function remainingHeadcount(requisition: { headcount: number; filledCount: number }): number {
  return Math.max(0, requisition.headcount - requisition.filledCount);
}

/** Split "Asha Rao Kulkarni" into first "Asha", last "Rao Kulkarni". */
export function splitName(full: string): { firstName: string; lastName: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: parts[0] ?? "", lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

// ---------- Scope ----------

/**
 * Plants the session may act on for a scope; null = any plant. COMPANY uses
 * plant access only; narrower scopes without plant rows fall back to the
 * plant of the user's own employee record (any plant when they have none).
 */
export async function allowedPlants(session: RecruitSession, scope: PermissionScope, client: Pick<Tx, "employee"> = db): Promise<string[] | null> {
  const ids = await plantIdsFor({ ...session, employeeId: session.employeeId ?? null });
  if (ids) return ids;
  if (scope === "COMPANY" || !session.employeeId) return null;
  const me = await client.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return me?.locationId ? [me.locationId] : null;
}

export interface RecruitViewer {
  session: RecruitSession;
  view: PermissionScope;
  manage: PermissionScope;
  raise: PermissionScope;
  interview: PermissionScope;
  offerApprove: PermissionScope;
  /** Sees every requisition/opening/candidate of their plants (not only their own). */
  wide: boolean;
  plants: string[] | null;
  canManage: boolean;
  /** Candidate CTC, budgets and offer pay. */
  showPay: boolean;
  canSeeOffers: boolean;
}

export async function recruitViewer(session: RecruitSession): Promise<RecruitViewer> {
  const [view, manage, raise, interview, offerApprove] = await Promise.all([
    permissionScope(session, "recruitment.view"), permissionScope(session, "recruitment.manage"), permissionScope(session, "recruitment.requisition.raise"),
    permissionScope(session, "recruitment.interview"), permissionScope(session, "recruitment.offer.approve"),
  ]);
  const canManage = manage !== "NONE";
  const wide = canManage || scopeAtLeast(view, "PLANT");
  const widest: PermissionScope = canManage ? manage : wide ? view : offerApprove !== "NONE" ? offerApprove : view;
  const plants = await allowedPlants(session, widest);
  return { session, view, manage, raise, interview, offerApprove, wide, plants, canManage, showPay: canManage, canSeeOffers: canManage || offerApprove !== "NONE" };
}

/** Throw 403 unless the viewer has any recruitment access. */
export function assertAnyAccess(viewer: RecruitViewer) {
  if (viewer.view === "NONE" && !viewer.canManage && viewer.raise === "NONE" && viewer.interview === "NONE" && viewer.offerApprove === "NONE") {
    throw new ApiError(403, "You do not have permission for this action");
  }
}

export function assertManage(viewer: RecruitViewer) {
  if (!viewer.canManage) throw new ApiError(403, "You do not have permission for this action");
}

const plantFilter = (plants: string[] | null) => (plants ? { locationId: { in: plants } } : {});

export function requisitionWhere(viewer: RecruitViewer): Prisma.JobRequisitionWhereInput {
  const { companyId, sub } = viewer.session;
  // An empty fragment inside OR does not mean "everything" to Prisma: leave OR out when unrestricted.
  if (viewer.wide) return viewer.plants ? { companyId, OR: [{ locationId: { in: viewer.plants } }, { requestedById: sub }] } : { companyId };
  return { companyId, requestedById: sub };
}

export function openingWhere(viewer: RecruitViewer): Prisma.JobOpeningWhereInput {
  const { companyId, sub } = viewer.session;
  if (viewer.wide) return { companyId, ...plantFilter(viewer.plants) };
  return { companyId, requisition: { is: { companyId, requestedById: sub } } };
}

export function applicationWhere(viewer: RecruitViewer): Prisma.JobApplicationWhereInput {
  const { companyId, sub } = viewer.session;
  const viaOpening: Prisma.JobApplicationWhereInput = viewer.view !== "NONE" || viewer.canManage ? { opening: openingWhere(viewer) } : { id: { in: [] } };
  if (viewer.wide) return { companyId, ...viaOpening };
  return { companyId, OR: [viaOpening, { interviews: { some: { interviewerUserId: sub } } }] };
}

/** Offers: recruitment.manage or recruitment.offer.approve, within the viewer's plants. */
export function offerWhere(viewer: RecruitViewer): Prisma.OfferWhereInput {
  const { companyId } = viewer.session;
  if (!viewer.canSeeOffers) return { id: { in: [] } };
  return { companyId, ...plantFilter(viewer.plants) };
}

/** A plant the viewer may act on (null plant only when unrestricted). */
export function assertPlant(plants: string[] | null, locationId: string | null | undefined, what = "this plant") {
  if (!plants) return;
  if (!locationId || !plants.includes(locationId)) throw new ApiError(403, `You do not have access to ${what}`);
}

// ---------- Org references ----------

/**
 * Department, designation and plant of the company; the plant within the
 * user's plants; a plant-bound department must belong to the chosen plant.
 */
export async function validateOrg(tx: Pick<Tx, "department" | "designation" | "location">, companyId: string, plants: string[] | null, input: {
  departmentId?: string | null; designationId?: string | null; locationId?: string | null; requirePlant?: boolean;
}) {
  const [department, designation, location] = await Promise.all([
    input.departmentId ? tx.department.findFirst({ where: { id: input.departmentId, companyId }, select: { id: true, name: true, locationId: true } }) : null,
    input.designationId ? tx.designation.findFirst({ where: { id: input.designationId, companyId }, select: { id: true, title: true } }) : null,
    input.locationId ? tx.location.findFirst({ where: { id: input.locationId, companyId }, select: { id: true, name: true } }) : null,
  ]);
  if (input.departmentId && !department) throw new ApiError(404, "Department not found");
  if (input.designationId && !designation) throw new ApiError(404, "Designation not found");
  if (input.locationId && !location) throw new ApiError(404, "Plant not found");
  if (plants && !location && (input.requirePlant ?? true)) throw new ApiError(400, "Choose the plant");
  if (location) assertPlant(plants, location.id);
  if (department?.locationId) {
    if (location && department.locationId !== location.id) throw new ApiError(400, `${department.name} belongs to another plant`);
    if (!location) assertPlant(plants, department.locationId, department.name);
  }
  return { department, designation, location };
}

// ---------- Applications ----------

/** Lock one company row FOR UPDATE; false when it is not in the company. */
export async function lockRow(tx: Tx, table: "JobRequisition" | "JobOpening" | "JobApplication" | "Offer" | "Interview", id: string, companyId: string): Promise<boolean> {
  type Rows = { id: string }[];
  let rows: Rows;
  switch (table) {
    case "JobRequisition": rows = await tx.$queryRaw<Rows>`SELECT id FROM JobRequisition WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`; break;
    case "JobOpening": rows = await tx.$queryRaw<Rows>`SELECT id FROM JobOpening WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`; break;
    case "JobApplication": rows = await tx.$queryRaw<Rows>`SELECT id FROM JobApplication WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`; break;
    case "Offer": rows = await tx.$queryRaw<Rows>`SELECT id FROM Offer WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`; break;
    case "Interview": rows = await tx.$queryRaw<Rows>`SELECT id FROM Interview WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`; break;
  }
  return rows.length > 0;
}

export interface ApplicationInput {
  openingId: string;
  candidateName: string;
  email: string;
  phone?: string | null;
  source?: string | null;
  currentCtc?: number | null;
  expectedCtc?: number | null;
  noticeDays?: number | null;
  resumeUrl?: string | null;
  notes?: string | null;
}

/** Same email or phone already in this opening (optionally ignoring one application). */
export async function duplicateCandidate(tx: Pick<Tx, "jobApplication">, openingId: string, email: string, phone: string | null | undefined, exceptId?: string) {
  const others = { openingId, ...(exceptId ? { id: { not: exceptId } } : {}) };
  const byEmail = await tx.jobApplication.findFirst({ where: { ...others, email: { equals: email.trim() } }, select: { id: true, candidateName: true } });
  if (byEmail) return byEmail;
  const key = phoneKey(phone);
  if (!key) return null;
  const withPhone = await tx.jobApplication.findMany({ where: { ...others, phone: { not: null } }, select: { id: true, candidateName: true, phone: true }, take: 5000 });
  return withPhone.find((row) => phoneKey(row.phone) === key) ?? null;
}

export async function addApplication(tx: Tx, viewer: RecruitViewer, input: ApplicationInput) {
  const { companyId, sub } = viewer.session;
  assertManage(viewer);
  await lockKey(tx, `opening-candidates:${input.openingId}`);
  const opening = await tx.jobOpening.findFirst({ where: { AND: [{ id: input.openingId }, openingWhere(viewer)] }, select: { id: true, title: true, isOpen: true, closesOn: true } });
  if (!opening) throw new ApiError(404, "Opening not found");
  if (!opening.isOpen) throw new ApiError(409, "This opening is closed");
  const today = await companyDay(companyId, tx);
  if (opening.closesOn && opening.closesOn < today) throw new ApiError(409, `This opening closed on ${iso(opening.closesOn)}`);
  const email = input.email.trim().toLowerCase();
  const clash = await duplicateCandidate(tx, opening.id, email, input.phone);
  if (clash) throw new ApiError(409, `${clash.candidateName} with this email or phone has already applied for this opening`);
  const application = await tx.jobApplication.create({
    data: {
      companyId, openingId: opening.id, candidateName: input.candidateName.trim(), email, phone: input.phone?.trim() || null,
      source: input.source?.trim() || null, currentCtc: input.currentCtc ?? null, expectedCtc: input.expectedCtc ?? null,
      noticeDays: input.noticeDays ?? null, resumeUrl: input.resumeUrl?.trim() || null, notes: input.notes?.trim() || null,
    },
  });
  // CTC figures are pay data: named, never stored in the audit log.
  await writeAudit({ companyId, userId: sub, action: "CANDIDATE_ADDED", entity: "JobApplication", entityId: application.id,
    meta: { openingId: opening.id, source: application.source, ctcGiven: input.currentCtc != null || input.expectedCtc != null } }, tx);
  return application;
}

export async function loadApplicationForUpdate(tx: Tx, viewer: RecruitViewer, id: string) {
  if (!(await lockRow(tx, "JobApplication", id, viewer.session.companyId))) throw new ApiError(404, "Candidate not found");
  const application = await tx.jobApplication.findFirst({ where: { AND: [{ id }, applicationWhere(viewer)] }, include: { opening: { select: { id: true, title: true, locationId: true, requisitionId: true } } } });
  if (!application) throw new ApiError(404, "Candidate not found");
  return application;
}

export async function moveStage(tx: Tx, viewer: RecruitViewer, id: string, to: Stage, reason?: string | null) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const application = await loadApplicationForUpdate(tx, viewer, id);
  const problem = stageMoveProblem(application.stage, to);
  if (problem) throw new ApiError(409, problem);
  const liveOffer = await tx.offer.findFirst({ where: { applicationId: id, status: { in: LIVE_OFFER } }, select: { id: true, status: true } });
  if (liveOffer) throw new ApiError(409, `This candidate has a live offer (${OFFER_STATUS_LABELS[liveOffer.status].toLowerCase()}); withdraw it first`);
  const note = reason?.trim() || null;
  if (to === "REJECTED" && (!note || note.length < 5)) throw new ApiError(400, "Give the reason for rejecting (at least 5 characters)");
  const updated = await tx.jobApplication.update({
    where: { id },
    data: { stage: to, rejectReason: to === "REJECTED" ? note : null },
  });
  if (to === "REJECTED") await closePendingInterviews(tx, companyId, sub, id, "rejected");
  await writeAudit({ companyId, userId: sub, action: to === "REJECTED" ? "CANDIDATE_REJECTED" : "CANDIDATE_STAGE_CHANGED", entity: "JobApplication", entityId: id,
    meta: { from: application.stage, to, ...(to === "REJECTED" ? { reason: note } : {}) } }, tx);
  return updated;
}

// ---------- Interviews ----------

/**
 * A candidate who leaves the pipeline (hired or rejected) has no interview
 * left to hold: rounds still waiting for a result are cancelled (removed, as
 * a cancel by HR does), their interviewers are told, and each is audited.
 * Rounds with a result stay as the record.
 */
export async function closePendingInterviews(tx: Tx, companyId: string, actorId: string, applicationId: string, outcome: "hired" | "rejected") {
  const pending = await tx.interview.findMany({ where: { companyId, applicationId, result: "PENDING" }, select: { id: true, round: true, interviewerUserId: true } });
  if (!pending.length) return 0;
  await tx.interview.deleteMany({ where: { id: { in: pending.map((row) => row.id) } } });
  for (const row of pending) {
    if (row.interviewerUserId && row.interviewerUserId !== actorId) {
      await notifyUsers(tx, [row.interviewerUserId], { type: "INFO", title: `Interview cancelled (round ${row.round}): the candidate was ${outcome}`, link: `${RECRUITMENT_LINK}?tab=interviews` });
    }
    await writeAudit({ companyId, userId: actorId, action: "INTERVIEW_CANCELLED", entity: "Interview", entityId: row.id, meta: { applicationId, round: row.round, reason: `candidate ${outcome}` } }, tx);
  }
  return pending.length;
}

/** Active company login that may record interview feedback. */
export async function assertInterviewer(tx: Pick<Tx, "user">, companyId: string, userId: string) {
  const user = await tx.user.findFirst({ where: { id: userId, companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: { id: true, role: true } });
  if (!user) throw new ApiError(404, "Interviewer not found");
  if ((await permissionScope({ companyId, role: user.role }, "recruitment.interview")) === "NONE") throw new ApiError(400, "That user's role cannot record interview feedback");
  return user;
}

export async function scheduleInterview(tx: Tx, viewer: RecruitViewer, input: { applicationId: string; round?: number | null; mode: string; scheduledAt: Date; interviewerUserId?: string | null }) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const application = await loadApplicationForUpdate(tx, viewer, input.applicationId);
  if (!["APPLIED", "SCREENING", "INTERVIEW"].includes(application.stage)) throw new ApiError(409, `Interviews are scheduled for candidates being screened or interviewed, not in ${STAGE_LABELS[application.stage as Stage] ?? application.stage}`);
  if (input.interviewerUserId) await assertInterviewer(tx, companyId, input.interviewerUserId);
  const previous = await tx.interview.findMany({ where: { applicationId: application.id }, select: { round: true, result: true } });
  const round = input.round ?? (previous.reduce((max, row) => Math.max(max, row.round), 0) + 1);
  if (previous.some((row) => row.round === round && row.result === "PENDING")) throw new ApiError(409, `Round ${round} is already scheduled; record its result or reschedule it`);
  const interview = await tx.interview.create({
    data: { companyId, applicationId: application.id, round, mode: input.mode, scheduledAt: input.scheduledAt, interviewerUserId: input.interviewerUserId ?? null, createdById: sub },
  });
  if (application.stage !== "INTERVIEW") await tx.jobApplication.update({ where: { id: application.id }, data: { stage: "INTERVIEW" } });
  if (input.interviewerUserId && input.interviewerUserId !== sub) {
    await notifyUsers(tx, [input.interviewerUserId], {
      type: "INFO", title: `Interview assigned: ${application.candidateName} (round ${round})`,
      body: `${application.opening.title} on ${input.scheduledAt.toISOString().slice(0, 16).replace("T", " ")} UTC`, link: `${RECRUITMENT_LINK}?tab=interviews`,
    });
  }
  await writeAudit({ companyId, userId: sub, action: "INTERVIEW_SCHEDULED", entity: "Interview", entityId: interview.id,
    meta: { applicationId: application.id, round, mode: input.mode, scheduledAt: input.scheduledAt.toISOString(), interviewerUserId: input.interviewerUserId ?? null } }, tx);
  return interview;
}

export interface InterviewUpdate {
  rating?: number | null;
  feedback?: string | null;
  result?: InterviewResult;
  scheduledAt?: Date;
  mode?: string;
  interviewerUserId?: string | null;
}

/** Feedback by the assigned interviewer (recruitment.interview) or HR; rescheduling by HR while the result is pending. */
export async function updateInterview(tx: Tx, viewer: RecruitViewer, id: string, input: InterviewUpdate) {
  const { companyId, sub } = viewer.session;
  if (!(await lockRow(tx, "Interview", id, companyId))) throw new ApiError(404, "Interview not found");
  const interview = await tx.interview.findFirst({
    where: { id, companyId, OR: [{ interviewerUserId: sub }, { application: applicationWhere(viewer) }] },
    include: { application: { select: { id: true, stage: true } } },
  });
  if (!interview) throw new ApiError(404, "Interview not found");
  const mine = interview.interviewerUserId === sub && viewer.interview !== "NONE";
  const reschedule = input.scheduledAt !== undefined || input.mode !== undefined || input.interviewerUserId !== undefined;
  const feedback = input.rating !== undefined || input.feedback !== undefined || input.result !== undefined;
  if (reschedule && !viewer.canManage) throw new ApiError(403, "Only HR can reschedule an interview");
  if (feedback && !mine && !viewer.canManage) throw new ApiError(403, "Only the interviewer or HR can record feedback");
  if (reschedule && interview.result !== "PENDING") throw new ApiError(409, "This interview already has a result; schedule a new round instead");
  if (["HIRED", "REJECTED"].includes(interview.application.stage) && (feedback || reschedule)) throw new ApiError(409, "This candidate is no longer in the pipeline");
  if (input.interviewerUserId) await assertInterviewer(tx, companyId, input.interviewerUserId);
  const result = input.result ?? interview.result;
  const text = input.feedback !== undefined ? input.feedback?.trim() || null : interview.feedback;
  if (["PASS", "FAIL", "HOLD"].includes(result) && (!text || text.length < 5)) throw new ApiError(400, "Write the interview feedback (at least 5 characters) with the result");
  const updated = await tx.interview.update({
    where: { id },
    data: {
      ...(input.rating !== undefined ? { rating: input.rating } : {}),
      ...(input.feedback !== undefined ? { feedback: text } : {}),
      ...(input.result !== undefined ? { result: input.result } : {}),
      ...(input.scheduledAt !== undefined ? { scheduledAt: input.scheduledAt } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.interviewerUserId !== undefined ? { interviewerUserId: input.interviewerUserId } : {}),
    },
  });
  if (input.interviewerUserId && input.interviewerUserId !== interview.interviewerUserId && input.interviewerUserId !== sub) {
    await notifyUsers(tx, [input.interviewerUserId], { type: "INFO", title: `Interview assigned (round ${interview.round})`, link: `${RECRUITMENT_LINK}?tab=interviews` });
  }
  await writeAudit({ companyId, userId: sub, action: reschedule ? "INTERVIEW_RESCHEDULED" : "INTERVIEW_FEEDBACK", entity: "Interview", entityId: id,
    meta: { result: updated.result, rating: updated.rating, ...(reschedule ? { scheduledAt: updated.scheduledAt.toISOString(), interviewerUserId: updated.interviewerUserId } : {}) } }, tx);
  return updated;
}

export async function cancelInterview(tx: Tx, viewer: RecruitViewer, id: string) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  if (!(await lockRow(tx, "Interview", id, companyId))) throw new ApiError(404, "Interview not found");
  const interview = await tx.interview.findFirst({ where: { id, companyId, application: applicationWhere(viewer) } });
  if (!interview) throw new ApiError(404, "Interview not found");
  if (interview.result !== "PENDING") throw new ApiError(409, "An interview with a result cannot be cancelled");
  await tx.interview.delete({ where: { id } });
  if (interview.interviewerUserId && interview.interviewerUserId !== sub) {
    await notifyUsers(tx, [interview.interviewerUserId], { type: "INFO", title: `Interview cancelled (round ${interview.round})`, link: `${RECRUITMENT_LINK}?tab=interviews` });
  }
  await writeAudit({ companyId, userId: sub, action: "INTERVIEW_CANCELLED", entity: "Interview", entityId: id, meta: { applicationId: interview.applicationId, round: interview.round } }, tx);
}
