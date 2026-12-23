import type { ApprovalRequest, Employee, Offer, OfferStatus, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler } from "../approval-handlers";
import { cancelApproval, startApproval } from "../approvals";
import { writeAudit } from "../audit";
import { notifyUsers } from "../notify";
import { companyDay, recordStatusChange } from "../lifecycle";
import { assignStructureOnHire, usableStructure } from "../salary";
import { issueLetter, missingVars, type LetterVars } from "../letters";
import { assertValidManager } from "@/app/api/employees/_lib";
import {
  LIVE_OFFER, OFFER_ENTITY, OFFER_STATUS_LABELS, RECRUITMENT_LINK, assertManage, assertPlant, iso, lockRow, num, offerWhere, applicationWhere,
  remainingHeadcount, round2, validateOrg, type RecruitViewer,
} from "../recruitment";
import { heldByOpenings } from "./requisition";

/**
 * Offers and conversion to an employee.
 *
 *   create (recruitment.manage) from a candidate in INTERVIEW / OFFER stage
 *     -> DRAFT, or PENDING + OFFER approval (amount = annual CTC); the
 *     candidate moves to OFFER. One live offer per candidate (partial index).
 *   approved -> APPROVED and the offer letter is issued (IssuedLetter,
 *     entityType "Offer"): the company's active OFFER template (most recently
 *     updated), else the built-in default below
 *   rejected / cancelled -> REJECTED / WITHDRAWN
 *   APPROVED -> SENT -> ACCEPTED / DECLINED (reason); WITHDRAWN by HR (reason)
 *   APPROVED / SENT past expiresOn -> EXPIRED (applied whenever offers are read)
 *   ACCEPTED -> convert (HR): Employee (+ login) like POST /api/employees,
 *     salary structure on hire, status history; offer CONVERTED, candidate
 *     HIRED, requisition filledCount + 1 (FILLED when full), one position
 *     taken off the opening.
 *
 * No REQUISITION_HIRE approval: the requisition and the offer were both
 * approved already; converting is HR recording that the person joined.
 */

type Tx = Prisma.TransactionClient;

export const DEFAULT_OFFER_LETTER = {
  subject: "Offer of employment: {{designation}}",
  body: [
    "Ref: {{refNo}}",
    "Date: {{date}}",
    "",
    "Dear {{candidateName}},",
    "",
    "We are pleased to offer you the position of {{designation}} ({{department}}) at {{plant}}, {{companyName}}.",
    "",
    "Your annual cost to company will be INR {{ctcAnnual}}, including a monthly basic salary of INR {{basicMonthly}}.",
    "",
    "Your date of joining will be {{joiningDate}}. Please confirm your acceptance by {{expiresOn}}; this offer lapses after that date.",
    "",
    "This offer is subject to verification of your documents and to the company's standing orders and policies.",
    "",
    "For {{companyName}}",
    "Human Resources",
  ].join("\n"),
};

const money = (value: number) => new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

export interface OfferInput {
  applicationId: string;
  designationId?: string | null;
  departmentId?: string | null;
  locationId?: string | null;
  structureId?: string | null;
  basicMonthly: number;
  ctcAnnual: number;
  joiningDate: Date;
  expiresOn: Date;
  submit: boolean;
}

/** Date/amount problems that need no database, or null. */
export function offerProblem(input: Pick<OfferInput, "basicMonthly" | "ctcAnnual" | "joiningDate" | "expiresOn">, today: Date): string | null {
  if (!(input.basicMonthly > 0)) return "Enter the monthly basic salary";
  if (!(input.ctcAnnual > 0)) return "Enter the annual CTC";
  if (round2(input.ctcAnnual) < round2(input.basicMonthly * 12)) return "The annual CTC cannot be less than twelve months of basic";
  if (input.joiningDate < today) return "The joining date cannot be in the past";
  if (input.expiresOn < today) return "The offer cannot expire in the past";
  if (input.expiresOn > input.joiningDate) return "The offer must expire on or before the joining date";
  return null;
}

async function lockOffer(tx: Tx, id: string, companyId: string) {
  if (!(await lockRow(tx, "Offer", id, companyId))) throw new ApiError(404, "Offer not found");
  return tx.offer.findUniqueOrThrow({ where: { id }, include: { application: { include: { opening: true } } } });
}

function liveClash(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This candidate already has a live offer");
  throw error;
}

/** APPROVED / SENT offers past their expiry date become EXPIRED. */
export async function expireOffers(tx: Tx, companyId: string, today?: Date): Promise<number> {
  const day = today ?? (await companyDay(companyId, tx));
  const due = await tx.offer.findMany({ where: { companyId, status: { in: ["APPROVED", "SENT"] }, expiresOn: { lt: day } }, select: { id: true }, take: 1000 });
  if (!due.length) return 0;
  const { count } = await tx.offer.updateMany({ where: { id: { in: due.map((o) => o.id) }, status: { in: ["APPROVED", "SENT"] }, expiresOn: { lt: day } }, data: { status: "EXPIRED" } });
  await writeAudit({ companyId, action: "OFFERS_EXPIRED", entity: OFFER_ENTITY, meta: { offerIds: due.map((o) => o.id), on: iso(day) } }, tx);
  return count;
}

export async function createOffer(tx: Tx, viewer: RecruitViewer, input: OfferInput): Promise<Offer> {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  if (!(await lockRow(tx, "JobApplication", input.applicationId, companyId))) throw new ApiError(404, "Candidate not found");
  const application = await tx.jobApplication.findFirst({
    where: { AND: [{ id: input.applicationId }, applicationWhere(viewer)] },
    include: { opening: { include: { requisition: true } } },
  });
  if (!application) throw new ApiError(404, "Candidate not found");
  if (!["INTERVIEW", "OFFER"].includes(application.stage)) throw new ApiError(409, "An offer is made to a candidate at the interview or offer stage");
  const requisition = application.opening.requisition;
  if (!requisition) throw new ApiError(409, "This opening is not linked to a requisition");
  if (requisition.status !== "APPROVED") throw new ApiError(409, "The requisition of this opening is no longer approved");
  if (remainingHeadcount(requisition) < 1) throw new ApiError(409, "Every position of this requisition is filled");
  const today = await companyDay(companyId, tx);
  const problem = offerProblem(input, today);
  if (problem) throw new ApiError(400, problem);

  const placement = {
    designationId: input.designationId ?? application.opening.designationId ?? requisition.designationId ?? null,
    departmentId: input.departmentId ?? application.opening.departmentId ?? requisition.departmentId ?? null,
    locationId: input.locationId ?? application.opening.locationId ?? requisition.locationId ?? null,
  };
  await validateOrg(tx, companyId, viewer.plants, placement);
  if (input.structureId) await usableStructure(tx, companyId, input.structureId);
  const live = await tx.offer.findFirst({ where: { applicationId: application.id, status: { in: LIVE_OFFER } }, select: { id: true } });
  if (live) throw new ApiError(409, "This candidate already has a live offer");

  const offer = await tx.offer.create({
    data: {
      companyId, applicationId: application.id, ...placement, structureId: input.structureId ?? null,
      basicMonthly: round2(input.basicMonthly), ctcAnnual: round2(input.ctcAnnual), joiningDate: input.joiningDate, expiresOn: input.expiresOn, createdById: sub,
    },
  }).catch(liveClash);
  if (application.stage !== "OFFER") await tx.jobApplication.update({ where: { id: application.id }, data: { stage: "OFFER" } });
  // Pay figures stay out of the audit log.
  await writeAudit({ companyId, userId: sub, action: "OFFER_CREATED", entity: OFFER_ENTITY, entityId: offer.id,
    meta: { applicationId: application.id, ...placement, structureId: offer.structureId, joiningDate: iso(input.joiningDate), expiresOn: iso(input.expiresOn) } }, tx);
  return input.submit ? submitOffer(tx, viewer, offer.id) : offer;
}

export async function submitOffer(tx: Tx, viewer: RecruitViewer, id: string): Promise<Offer> {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const offer = await lockOffer(tx, id, companyId);
  if (offer.status !== "DRAFT") throw new ApiError(409, "Only a draft offer can be submitted");
  const designation = offer.designationId ? await tx.designation.findFirst({ where: { id: offer.designationId, companyId }, select: { title: true } }) : null;
  const approval = await startApproval(tx, {
    companyId, module: "OFFER", entityType: OFFER_ENTITY, entityId: offer.id,
    // No pay in the title: it reaches approvers' notifications.
    title: `Offer: ${offer.application.candidateName} for ${designation?.title ?? offer.application.opening.title} from ${iso(offer.joiningDate)}`,
    requesterUserId: sub, amount: num(offer.ctcAnnual),
    ...(offer.locationId ? { locationId: offer.locationId } : {}),
    ...(offer.departmentId ? { departmentId: offer.departmentId } : {}),
  });
  const updated = await tx.offer.update({ where: { id }, data: { status: "PENDING", approvalRequestId: approval.id } });
  await writeAudit({ companyId, userId: sub, action: "OFFER_SUBMITTED", entity: OFFER_ENTITY, entityId: id, meta: { approvalRequestId: approval.id } }, tx);
  return updated;
}

type OfferWithApplication = Awaited<ReturnType<typeof lockOffer>>;

/** Letter fields of an offer. */
export async function offerLetterVars(tx: Tx, offer: OfferWithApplication): Promise<LetterVars> {
  const { companyId } = offer;
  const [company, designation, department, location, structure] = await Promise.all([
    tx.company.findUnique({ where: { id: companyId }, select: { name: true } }),
    offer.designationId ? tx.designation.findFirst({ where: { id: offer.designationId, companyId }, select: { title: true } }) : null,
    offer.departmentId ? tx.department.findFirst({ where: { id: offer.departmentId, companyId }, select: { name: true } }) : null,
    offer.locationId ? tx.location.findFirst({ where: { id: offer.locationId, companyId }, select: { name: true } }) : null,
    offer.structureId ? tx.salaryStructure.findFirst({ where: { id: offer.structureId, companyId }, select: { name: true } }) : null,
  ]);
  const name = offer.application.candidateName.trim();
  const [firstName, ...rest] = name.split(/\s+/);
  return {
    candidateName: name, firstName, lastName: rest.join(" ") || "-", email: offer.application.email,
    designation: designation?.title ?? offer.application.opening.title, openingTitle: offer.application.opening.title,
    department: department?.name ?? "-", plant: location?.name ?? "-", location: location?.name ?? "-",
    companyName: company?.name ?? "-", salaryStructure: structure?.name ?? "-",
    basicMonthly: money(num(offer.basicMonthly) ?? 0), ctcAnnual: money(num(offer.ctcAnnual) ?? 0),
    joiningDate: iso(offer.joiningDate), expiresOn: iso(offer.expiresOn),
  };
}

/**
 * Issue (or reissue) the offer letter: `templateId`, else the company's most
 * recently updated active OFFER template, else the built-in default.
 */
export async function issueOfferLetter(tx: Tx, offer: OfferWithApplication, issuedById: string, templateId?: string | null) {
  const template = templateId
    ? await tx.letterTemplate.findFirst({ where: { id: templateId, companyId: offer.companyId, isActive: true } })
    : await tx.letterTemplate.findFirst({ where: { companyId: offer.companyId, kind: "OFFER", isActive: true }, orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }] });
  if (templateId && !template) throw new ApiError(404, "Letter template not found or inactive");
  if (template && template.kind !== "OFFER") throw new ApiError(400, "Choose an offer letter template");
  const vars = await offerLetterVars(tx, offer);
  if (template) {
    // refNo and date are filled by issueLetter itself.
    const missing = missingVars(`${template.subject}\n${template.body}`, { ...vars, refNo: "x", date: "x" });
    if (missing.length) throw new ApiError(409, `The offer letter template "${template.name}" uses fields an offer cannot fill: ${missing.join(", ")}. Correct the template, then try again`);
  }
  return issueLetter(tx, {
    companyId: offer.companyId, kind: "OFFER", issuedById,
    ...(template ? { templateId: template.id } : DEFAULT_OFFER_LETTER),
    vars, recipient: `${offer.application.candidateName} <${offer.application.email}>`, employeeId: offer.employeeId ?? null,
    entityType: OFFER_ENTITY, entityId: offer.id, issuedOn: await companyDay(offer.companyId, tx),
  });
}

export type OfferAction = "submit" | "send" | "accept" | "decline" | "withdraw";

/**
 * submit   DRAFT -> PENDING (approval)
 * send     APPROVED -> SENT (optionally reissuing the letter from another template)
 * accept   APPROVED / SENT -> ACCEPTED
 * decline  APPROVED / SENT -> DECLINED (reason)
 * withdraw DRAFT / APPROVED / SENT / ACCEPTED -> WITHDRAWN (reason); PENDING through the approval engine
 */
export async function offerAction(tx: Tx, viewer: RecruitViewer, id: string, action: OfferAction, input: { reason?: string | null; templateId?: string | null }) {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  if (action === "submit") return submitOffer(tx, viewer, id);
  const offer = await lockOffer(tx, id, companyId);
  const visible = await tx.offer.count({ where: { AND: [{ id }, offerWhere(viewer)] } });
  if (!visible) throw new ApiError(404, "Offer not found");
  // Callers run expireOffers first; this catches an offer lapsing in between.
  const today = await companyDay(companyId, tx);
  const lapsed = offer.status === "EXPIRED" || ((offer.status === "APPROVED" || offer.status === "SENT") && offer.expiresOn < today);
  if (lapsed && action !== "withdraw") throw new ApiError(409, `This offer expired on ${iso(offer.expiresOn)}; make a new offer`);
  const reason = input.reason?.trim() || null;
  const from = offer.status;
  const need = (allowed: OfferStatus[], message: string) => { if (!allowed.includes(from)) throw new ApiError(409, message); };
  let data: Prisma.OfferUpdateInput;
  let letterId: string | null = null;
  switch (action) {
    case "send":
      need(["APPROVED"], "Only an approved offer can be sent");
      if (input.templateId) letterId = (await issueOfferLetter(tx, offer, sub, input.templateId)).id;
      data = { status: "SENT", ...(letterId ? { letterId } : {}) };
      break;
    case "accept":
      need(["APPROVED", "SENT"], "Only an approved or sent offer can be accepted");
      data = { status: "ACCEPTED", decidedAt: new Date() };
      break;
    case "decline":
      need(["APPROVED", "SENT"], "Only an approved or sent offer can be declined");
      if (!reason || reason.length < 3) throw new ApiError(400, "Record why the candidate declined");
      data = { status: "DECLINED", decidedAt: new Date(), declineReason: reason };
      break;
    case "withdraw":
      if (!reason || reason.length < 5) throw new ApiError(400, "Give the reason for withdrawing (at least 5 characters)");
      if (from === "PENDING") {
        if (!offer.approvalRequestId) throw new ApiError(409, "This offer has no approval to cancel");
        await cancelApproval(tx, { requestId: offer.approvalRequestId, session: viewer.session, reason });
        return tx.offer.findUniqueOrThrow({ where: { id } });
      }
      need(["DRAFT", "APPROVED", "SENT", "ACCEPTED"], `A ${OFFER_STATUS_LABELS[from].toLowerCase()} offer cannot be withdrawn`);
      data = { status: "WITHDRAWN", decidedAt: new Date(), declineReason: reason };
      break;
  }
  const updated = await tx.offer.update({ where: { id }, data });
  await writeAudit({ companyId, userId: sub, action: `OFFER_${updated.status}`, entity: OFFER_ENTITY, entityId: id, meta: { from, ...(reason ? { reason } : {}), ...(letterId ? { letterId } : {}) } }, tx);
  return updated;
}

// ---------- Convert ----------

export interface ConvertInput {
  employeeCode: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string | null;
  dateOfJoining?: Date | null;
  managerId?: string | null;
  defaultShiftId?: string | null;
  noticePeriodDays?: number | null;
  probationEndsOn?: Date | null;
  createLogin: boolean;
}

/**
 * Create the employee for an ACCEPTED offer. Mirrors POST /api/employees
 * (clash checks, org references, manager loop check, login with a temporary
 * password, status history "Joined", structure on hire, EMPLOYEE_CREATED
 * audit); the caller hashes the temporary password outside the transaction.
 */
export async function convertOffer(tx: Tx, viewer: RecruitViewer, id: string, input: ConvertInput, passwordHash: string | null): Promise<{ employee: Employee; offer: Offer }> {
  assertManage(viewer);
  const { companyId, sub } = viewer.session;
  const offer = await lockOffer(tx, id, companyId);
  const visible = await tx.offer.count({ where: { AND: [{ id }, offerWhere(viewer)] } });
  if (!visible) throw new ApiError(404, "Offer not found");
  if (offer.status !== "ACCEPTED") throw new ApiError(409, offer.status === "CONVERTED" ? "This offer was already converted" : "Only an accepted offer can be converted into an employee");
  if (offer.application.stage !== "OFFER") throw new ApiError(409, "This candidate is no longer at the offer stage");
  assertPlant(viewer.plants, offer.locationId);
  const requisitionId = offer.application.opening.requisitionId;
  if (!requisitionId) throw new ApiError(409, "This opening is not linked to a requisition");
  if (!(await lockRow(tx, "JobRequisition", requisitionId, companyId))) throw new ApiError(404, "Requisition not found");
  const requisition = await tx.jobRequisition.findUniqueOrThrow({ where: { id: requisitionId } });
  if (requisition.status !== "APPROVED") throw new ApiError(409, `The requisition is ${requisition.status.toLowerCase()}; nobody more can be hired against it`);
  const remaining = remainingHeadcount(requisition);
  if (remaining < 1) throw new ApiError(409, "Every position of this requisition is filled");
  if (!(await lockRow(tx, "JobOpening", offer.application.opening.id, companyId))) throw new ApiError(404, "Opening not found");
  const opening = await tx.jobOpening.findUniqueOrThrow({ where: { id: offer.application.opening.id } });
  // After this hire, open openings must still fit the positions left.
  const heldAfter = (await heldByOpenings(tx, requisition.id, opening.id)) + (opening.isOpen ? Math.max(0, opening.openings - 1) : 0);
  if (heldAfter > remaining - 1) throw new ApiError(409, "The remaining positions of this requisition are all held by other open openings; close one of them first");

  const email = input.email.trim().toLowerCase();
  const employeeCode = input.employeeCode.trim().toUpperCase();
  const clash = await tx.employee.findFirst({ where: { companyId, OR: [{ email: { equals: email, mode: "insensitive" } }, { employeeCode }] }, select: { id: true } });
  if (clash) throw new ApiError(409, "An employee with this email or code already exists");
  if (passwordHash && (await tx.user.findUnique({ where: { email }, select: { id: true } }))) throw new ApiError(409, "A login with this email already exists");
  await validateOrg(tx, companyId, viewer.plants, { departmentId: offer.departmentId, designationId: offer.designationId, locationId: offer.locationId, requirePlant: false });
  if (input.managerId) await assertValidManager(tx, companyId, null, input.managerId);
  if (input.defaultShiftId && !(await tx.shiftType.count({ where: { id: input.defaultShiftId, companyId } }))) throw new ApiError(404, "Shift not found");
  const dateOfJoining = input.dateOfJoining ?? offer.joiningDate;
  if (input.probationEndsOn && input.probationEndsOn < dateOfJoining) throw new ApiError(400, "Probation end cannot be before the date of joining");
  const basic = num(offer.basicMonthly) ?? 0;

  const user = passwordHash ? await tx.user.create({ data: { email, passwordHash, role: "EMPLOYEE", companyId, mustChangePassword: true } }) : null;
  const employee = await tx.employee.create({
    data: {
      companyId, employeeCode, firstName: input.firstName.trim(), lastName: input.lastName.trim(), email, phone: input.phone?.trim() || offer.application.phone || null,
      dateOfJoining, departmentId: offer.departmentId, designationId: offer.designationId, locationId: offer.locationId,
      managerId: input.managerId || null, defaultShiftId: input.defaultShiftId || null, employmentType: requisition.employmentType,
      baseSalary: basic, userId: user?.id, noticePeriodDays: input.noticePeriodDays ?? null, probationEndsOn: input.probationEndsOn ?? null,
    },
  });
  await recordStatusChange(tx, { companyId, employeeId: employee.id, fromStatus: null, toStatus: employee.status,
    effectiveOn: employee.dateOfJoining, reason: "Joined", changedById: sub, lifecycle: "Live" });
  await assignStructureOnHire(tx, { companyId, employeeId: employee.id, structureId: offer.structureId, basic, effectiveFrom: employee.dateOfJoining, actorUserId: sub });
  await writeAudit({ companyId, userId: sub, action: "EMPLOYEE_CREATED", entity: "Employee", entityId: employee.id, meta: {
    employeeCode, name: `${employee.firstName} ${employee.lastName}`, email, dateOfJoining: iso(dateOfJoining), employmentType: employee.employmentType,
    departmentId: employee.departmentId, designationId: employee.designationId, locationId: employee.locationId, managerId: employee.managerId,
    defaultShiftId: employee.defaultShiftId, login: !!user, sensitiveFieldsSet: basic > 0 ? ["baseSalary"] : [], fromOfferId: offer.id,
  } }, tx);

  const updatedOffer = await tx.offer.update({ where: { id }, data: { status: "CONVERTED", employeeId: employee.id } });
  await tx.jobApplication.update({ where: { id: offer.applicationId }, data: { stage: "HIRED", employeeId: employee.id } });
  const filledCount = requisition.filledCount + 1;
  await tx.jobRequisition.update({ where: { id: requisition.id }, data: { filledCount, ...(filledCount >= requisition.headcount ? { status: "FILLED" } : {}) } });
  if (opening.isOpen) {
    const left = Math.max(0, opening.openings - 1);
    await tx.jobOpening.update({ where: { id: opening.id }, data: { openings: left, ...(left === 0 ? { isOpen: false } : {}) } });
  }
  if (filledCount >= requisition.headcount) await tx.jobOpening.updateMany({ where: { requisitionId: requisition.id, isOpen: true }, data: { isOpen: false } });
  await tx.issuedLetter.updateMany({ where: { companyId, entityType: OFFER_ENTITY, entityId: offer.id }, data: { employeeId: employee.id } });
  if (requisition.requestedById !== sub) {
    await notifyUsers(tx, [requisition.requestedById], { type: "INFO", title: `Position filled: ${requisition.title}`, body: `${employee.firstName} ${employee.lastName} joins on ${iso(dateOfJoining)}`, link: RECRUITMENT_LINK });
  }
  await writeAudit({ companyId, userId: sub, action: "OFFER_CONVERTED", entity: OFFER_ENTITY, entityId: id,
    meta: { employeeId: employee.id, requisitionId: requisition.id, filledCount, headcount: requisition.headcount } }, tx);
  return { employee, offer: updatedOffer };
}

// ---------- Approval handler ----------

async function offerOf(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== OFFER_ENTITY) throw new ApiError(400, "This approval is not an offer");
  const offer = await lockOffer(tx, request.entityId, request.companyId);
  return offer.status === "PENDING" && offer.approvalRequestId === request.id ? offer : null;
}

export async function applyOfferOutcome(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED") {
  const offer = await offerOf(tx, request);
  if (!offer) {
    if (outcome === "APPROVED") throw new ApiError(409, "This offer is no longer waiting for this approval");
    return;
  }
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
  const actor = action?.actorUserId ?? offer.createdById;
  if (outcome !== "APPROVED") {
    const status = outcome === "REJECTED" ? "REJECTED" : "WITHDRAWN";
    await tx.offer.update({ where: { id: offer.id }, data: { status, decidedAt: new Date(), ...(action?.comment ? { declineReason: action.comment } : {}) } });
    await writeAudit({ companyId: offer.companyId, userId: actor, action: `OFFER_${status}`, entity: OFFER_ENTITY, entityId: offer.id, meta: { approvalRequestId: request.id } }, tx);
    return;
  }
  const today = await companyDay(offer.companyId, tx);
  if (offer.expiresOn < today) throw new ApiError(409, `This offer expired on ${iso(offer.expiresOn)} while waiting; reject it and make a new offer`);
  const letter = await issueOfferLetter(tx, offer, actor);
  await tx.offer.update({ where: { id: offer.id }, data: { status: "APPROVED", letterId: letter.id } });
  await writeAudit({ companyId: offer.companyId, userId: actor, action: "OFFER_APPROVED", entity: OFFER_ENTITY, entityId: offer.id, meta: { approvalRequestId: request.id, letterId: letter.id, refNo: letter.refNo } }, tx);
}

registerApprovalHandler("OFFER", {
  onApproved: (tx, request) => applyOfferOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyOfferOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyOfferOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving issues the offer letter.`,
});
