import type { ApprovalRequest, EmploymentType, JobRequisition, PermissionScope, Prisma, RequisitionReason } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler } from "../approval-handlers";
import { cancelApproval, startApproval } from "../approvals";
import { writeAudit } from "../audit";
import { notifyUsers } from "../notify";
import { OPEN_STAGES, companyDay } from "../lifecycle";
import { scopedEmployeeWhere } from "../plant-scope";
import {
  LIVE_OFFER, LIVE_REQUISITION, REASON_LABELS, REQUISITION_ENTITY, RECRUITMENT_LINK, allowedPlants, assertManage, iso, lockRow, num,
  openingWhere, remainingHeadcount, requisitionAmount, requisitionWhere, round2, validateOrg, type RecruitSession, type RecruitViewer,
} from "../recruitment";

/**
 * Manpower requisitions.
 *
 *   raise (recruitment.requisition.raise; managers TEAM, HR) -> DRAFT, or
 *     straight to PENDING + RECRUITMENT_REQUISITION approval
 *     (amount = budget max x 12 x headcount when a budget is given)
 *   approved -> APPROVED: openings may be created against it
 *   rejected / cancelled -> REJECTED / CANCELLED
 *   APPROVED -> FILLED when every position is hired (offer conversion)
 *   APPROVED -> CLOSED / CANCELLED by HR (recruitment.manage); its openings close
 *
 * A REPLACEMENT names the employee being replaced: someone in the raiser's
 * scope who has exited, is leaving or has an open separation, and who is not
 * already covered by another live requisition.
 */

type Tx = Prisma.TransactionClient;

export interface RequisitionInput {
  title: string;
  departmentId?: string | null;
  designationId?: string | null;
  locationId?: string | null;
  employmentType: EmploymentType;
  headcount: number;
  reason: RequisitionReason;
  reasonNote: string;
  replacesEmployeeId?: string | null;
  budgetMonthlyMin?: number | null;
  budgetMonthlyMax?: number | null;
  neededBy?: Date | null;
  submit: boolean;
}

/** Shape problems that need no database, or null. */
export function requisitionProblem(input: Pick<RequisitionInput, "reason" | "reasonNote" | "replacesEmployeeId" | "headcount" | "budgetMonthlyMin" | "budgetMonthlyMax">): string | null {
  if (!input.reason) return "Choose the reason for this requisition";
  if ((input.reasonNote ?? "").trim().length < 10) return "Explain the reason in at least 10 characters";
  if (!Number.isInteger(input.headcount) || input.headcount < 1) return "Headcount must be at least 1";
  if (input.reason === "REPLACEMENT") {
    if (!input.replacesEmployeeId) return "Choose the employee being replaced";
    if (input.headcount !== 1) return "A replacement requisition replaces one employee: headcount must be 1";
  } else if (input.replacesEmployeeId) {
    return "Only a replacement requisition names an employee being replaced";
  }
  const { budgetMonthlyMin: min, budgetMonthlyMax: max } = input;
  if ((min != null && min < 0) || (max != null && max < 0)) return "The budget cannot be negative";
  if (min != null && max != null && min > max) return "The minimum budget cannot be more than the maximum";
  return null;
}

/** Employee being replaced: in scope, exited / leaving / separating, not already replaced. */
async function replacedEmployee(tx: Tx, session: RecruitSession, scope: PermissionScope, employeeId: string, exceptRequisitionId?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`requisition-replaces:${employeeId}`}))`;
  const employee = await tx.employee.findFirst({
    where: { AND: [{ id: employeeId, companyId: session.companyId }, await scopedEmployeeWhere({ ...session, employeeId: session.employeeId ?? null }, scope)] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfLeaving: true, departmentId: true, designationId: true, locationId: true,
      separations: { where: { stage: { in: OPEN_STAGES } }, select: { id: true }, take: 1 } },
  });
  if (!employee) throw new ApiError(404, "Employee being replaced not found");
  const leaving = employee.status === "EXITED" || !!employee.dateOfLeaving || employee.separations.length > 0;
  if (!leaving) throw new ApiError(409, `${employee.firstName} ${employee.lastName} (${employee.employeeCode}) has not exited and has no open separation; choose another reason`);
  const other = await tx.jobRequisition.findFirst({
    where: { companyId: session.companyId, replacesEmployeeId: employee.id, status: { in: LIVE_REQUISITION }, ...(exceptRequisitionId ? { id: { not: exceptRequisitionId } } : {}) },
    select: { id: true, title: true },
  });
  if (other) throw new ApiError(409, `A requisition to replace ${employee.employeeCode} already exists (${other.title})`);
  return employee;
}

export async function raiseRequisition(tx: Tx, session: RecruitSession, scope: PermissionScope, input: RequisitionInput): Promise<JobRequisition> {
  const problem = requisitionProblem(input);
  if (problem) throw new ApiError(400, problem);
  const replaced = input.reason === "REPLACEMENT" ? await replacedEmployee(tx, session, scope, input.replacesEmployeeId!) : null;
  // A replacement defaults to the departing employee's placement.
  const placement = {
    departmentId: input.departmentId ?? replaced?.departmentId ?? null,
    designationId: input.designationId ?? replaced?.designationId ?? null,
    locationId: input.locationId ?? replaced?.locationId ?? null,
  };
  const plants = await allowedPlants(session, scope, tx);
  await validateOrg(tx, session.companyId, plants, placement);
  const today = await companyDay(session.companyId, tx);
  if (input.neededBy && input.neededBy < today) throw new ApiError(400, "The needed-by date cannot be in the past");

  const requisition = await tx.jobRequisition.create({
    data: {
      companyId: session.companyId, title: input.title.trim(), ...placement, employmentType: input.employmentType, headcount: input.headcount,
      reason: input.reason, reasonNote: input.reasonNote.trim(), replacesEmployeeId: replaced?.id ?? null,
      budgetMonthlyMin: input.budgetMonthlyMin != null ? round2(input.budgetMonthlyMin) : null,
      budgetMonthlyMax: input.budgetMonthlyMax != null ? round2(input.budgetMonthlyMax) : null,
      neededBy: input.neededBy ?? null, requestedById: session.sub,
    },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REQUISITION_RAISED", entity: REQUISITION_ENTITY, entityId: requisition.id,
    meta: { title: requisition.title, reason: input.reason, headcount: input.headcount, replacesEmployeeId: replaced?.id ?? null, ...placement, budgetGiven: input.budgetMonthlyMax != null || input.budgetMonthlyMin != null } }, tx);
  return input.submit ? submitRequisition(tx, session, requisition.id) : requisition;
}

async function lockRequisition(tx: Tx, id: string, companyId: string) {
  if (!(await lockRow(tx, "JobRequisition", id, companyId))) throw new ApiError(404, "Requisition not found");
  return tx.jobRequisition.findUniqueOrThrow({ where: { id } });
}

/** Send a DRAFT for approval; only its requester. */
export async function submitRequisition(tx: Tx, session: RecruitSession, id: string): Promise<JobRequisition> {
  const requisition = await lockRequisition(tx, id, session.companyId);
  if (requisition.requestedById !== session.sub) throw new ApiError(403, "Only the person who raised this requisition can submit it");
  if (requisition.status !== "DRAFT") throw new ApiError(409, "Only a draft requisition can be submitted");
  const approval = await startApproval(tx, {
    companyId: session.companyId, module: "RECRUITMENT_REQUISITION", entityType: REQUISITION_ENTITY, entityId: requisition.id,
    // No budget in the title: it reaches approvers' notifications.
    title: `Requisition: ${requisition.title} x${requisition.headcount} (${REASON_LABELS[requisition.reason]})`,
    requesterUserId: session.sub,
    amount: requisitionAmount(num(requisition.budgetMonthlyMax), requisition.headcount),
    ...(requisition.locationId ? { locationId: requisition.locationId } : {}),
    ...(requisition.departmentId ? { departmentId: requisition.departmentId } : {}),
  });
  const updated = await tx.jobRequisition.update({ where: { id }, data: { status: "PENDING", approvalRequestId: approval.id } });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REQUISITION_SUBMITTED", entity: REQUISITION_ENTITY, entityId: id, meta: { approvalRequestId: approval.id } }, tx);
  return updated;
}

/** Positions of the requisition's open openings (they hold part of the remaining headcount). */
export async function heldByOpenings(tx: Pick<Tx, "jobOpening">, requisitionId: string, exceptOpeningId?: string) {
  const sum = await tx.jobOpening.aggregate({ where: { requisitionId, isOpen: true, ...(exceptOpeningId ? { id: { not: exceptOpeningId } } : {}) }, _sum: { openings: true } });
  return sum._sum.openings ?? 0;
}

async function assertNoLiveOffers(tx: Tx, requisitionId: string) {
  const live = await tx.offer.count({ where: { status: { in: LIVE_OFFER }, application: { opening: { requisitionId } } } });
  if (live) throw new ApiError(409, `${live} live offer${live === 1 ? "" : "s"} against this requisition must be withdrawn, declined or converted first`);
}

/**
 * cancel – DRAFT by its requester or HR; PENDING through the approval engine
 *          (requester or an administrator); APPROVED with nobody hired by HR
 * close  – APPROVED (partly filled) by HR: no more hiring against it
 */
export async function endRequisition(tx: Tx, viewer: RecruitViewer, id: string, action: "cancel" | "close", reason: string): Promise<JobRequisition> {
  const { session } = viewer;
  const requisition = await lockRequisition(tx, id, session.companyId);
  const visible = await tx.jobRequisition.count({ where: { AND: [{ id }, requisitionWhere(viewer)] } });
  if (!visible) throw new ApiError(404, "Requisition not found");
  const own = requisition.requestedById === session.sub;

  if (action === "cancel" && requisition.status === "PENDING") {
    if (!requisition.approvalRequestId) throw new ApiError(409, "This requisition has no approval to cancel");
    await cancelApproval(tx, { requestId: requisition.approvalRequestId, session, reason });
    return tx.jobRequisition.findUniqueOrThrow({ where: { id } });
  }
  if (action === "cancel" && requisition.status === "DRAFT") {
    if (!own) assertManage(viewer);
  } else {
    assertManage(viewer);
    if (requisition.status !== "APPROVED") throw new ApiError(409, action === "cancel" ? "This requisition can no longer be cancelled" : "Only an approved requisition can be closed");
    if (action === "cancel" && requisition.filledCount > 0) throw new ApiError(409, "Someone was already hired against this requisition; close it instead");
    await assertNoLiveOffers(tx, id);
    await tx.jobOpening.updateMany({ where: { requisitionId: id, isOpen: true }, data: { isOpen: false } });
  }
  const status = action === "cancel" ? "CANCELLED" : "CLOSED";
  const updated = await tx.jobRequisition.update({ where: { id }, data: { status } });
  if (!own) await notifyUsers(tx, [requisition.requestedById], { type: "INFO", title: `Requisition ${status === "CLOSED" ? "closed" : "cancelled"}: ${requisition.title}`, body: reason.slice(0, 200), link: RECRUITMENT_LINK });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: `REQUISITION_${status}`, entity: REQUISITION_ENTITY, entityId: id, meta: { reason, from: requisition.status, filledCount: requisition.filledCount } }, tx);
  return updated;
}

// ---------- Openings ----------

export async function createOpening(tx: Tx, viewer: RecruitViewer, input: { requisitionId: string; title?: string | null; description?: string | null; openings: number; closesOn?: Date | null }) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const requisition = await lockRequisition(tx, input.requisitionId, companyId);
  const visible = await tx.jobRequisition.count({ where: { AND: [{ id: requisition.id }, requisitionWhere(viewer)] } });
  if (!visible) throw new ApiError(404, "Requisition not found");
  if (viewer.plants && (!requisition.locationId || !viewer.plants.includes(requisition.locationId))) throw new ApiError(403, "You do not have access to this requisition's plant");
  if (requisition.status !== "APPROVED") throw new ApiError(409, "An opening can be created only against an approved requisition");
  if (!Number.isInteger(input.openings) || input.openings < 1) throw new ApiError(400, "Positions must be at least 1");
  const remaining = remainingHeadcount(requisition) - (await heldByOpenings(tx, requisition.id));
  if (input.openings > remaining) {
    throw new ApiError(409, remaining > 0 ? `Only ${remaining} position${remaining === 1 ? "" : "s"} of this requisition ${remaining === 1 ? "is" : "are"} not yet in an open opening` : "Every position of this requisition is already in an open opening or filled");
  }
  const today = await companyDay(companyId, tx);
  if (input.closesOn && input.closesOn < today) throw new ApiError(400, "The closing date cannot be in the past");
  const opening = await tx.jobOpening.create({
    data: {
      companyId, title: input.title?.trim() || requisition.title, description: input.description?.trim() || null,
      departmentId: requisition.departmentId, designationId: requisition.designationId, locationId: requisition.locationId,
      openings: input.openings, requisitionId: requisition.id, closesOn: input.closesOn ?? null,
    },
  });
  await writeAudit({ companyId, userId: sub, action: "OPENING_CREATED", entity: "JobOpening", entityId: opening.id, meta: { requisitionId: requisition.id, openings: input.openings, closesOn: input.closesOn ? iso(input.closesOn) : null } }, tx);
  return opening;
}

export async function setOpeningOpen(tx: Tx, viewer: RecruitViewer, id: string, open: boolean) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const found = await tx.jobOpening.findFirst({ where: { AND: [{ id }, openingWhere(viewer)] }, select: { id: true, requisitionId: true } });
  if (!found) throw new ApiError(404, "Opening not found");
  // Requisition first, then the opening: the same order as creating an opening.
  const requisition = found.requisitionId ? await lockRequisition(tx, found.requisitionId, companyId) : null;
  if (!(await lockRow(tx, "JobOpening", id, companyId))) throw new ApiError(404, "Opening not found");
  const opening = await tx.jobOpening.findUniqueOrThrow({ where: { id } });
  if (opening.isOpen === open) throw new ApiError(409, open ? "This opening is already open" : "This opening is already closed");
  if (open) {
    if (!requisition || requisition.status !== "APPROVED") throw new ApiError(409, "An opening can be reopened only while its requisition is approved");
    if (opening.openings < 1) throw new ApiError(409, "Every position of this opening is filled");
    const remaining = remainingHeadcount(requisition) - (await heldByOpenings(tx, requisition.id, id));
    if (opening.openings > remaining) throw new ApiError(409, `Only ${Math.max(0, remaining)} position(s) of the requisition are free; this opening needs ${opening.openings}`);
  }
  const updated = await tx.jobOpening.update({ where: { id }, data: { isOpen: open } });
  await writeAudit({ companyId, userId: sub, action: open ? "OPENING_REOPENED" : "OPENING_CLOSED", entity: "JobOpening", entityId: id, meta: { requisitionId: opening.requisitionId } }, tx);
  return updated;
}

// ---------- Approval handler ----------

async function requisitionOf(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== REQUISITION_ENTITY) throw new ApiError(400, "This approval is not a requisition");
  const requisition = await lockRequisition(tx, request.entityId, request.companyId);
  return requisition.status === "PENDING" && requisition.approvalRequestId === request.id ? requisition : null;
}

async function finalActor(tx: Tx, request: ApprovalRequest) {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
  return action ?? null;
}

export async function applyRequisitionOutcome(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED") {
  const requisition = await requisitionOf(tx, request);
  if (!requisition) {
    if (outcome === "APPROVED") throw new ApiError(409, "This requisition is no longer waiting for this approval");
    return;
  }
  const action = await finalActor(tx, request);
  await tx.jobRequisition.update({ where: { id: requisition.id }, data: { status: outcome } });
  await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: `REQUISITION_${outcome}`, entity: REQUISITION_ENTITY, entityId: requisition.id,
    meta: { approvalRequestId: request.id, ...(action?.comment ? { note: action.comment } : {}) } }, tx);
}

registerApprovalHandler("RECRUITMENT_REQUISITION", {
  onApproved: (tx, request) => applyRequisitionOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyRequisitionOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyRequisitionOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving lets HR open positions against it.`,
});
