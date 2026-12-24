/**
 * Shared by the recruitment routes. Not a route file: Next.js only treats
 * route.ts as an endpoint, so this module is private to src/app/api/recruitment.
 */
import { z } from "zod";
import type { OfferStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { approvalPeople } from "@/lib/approvals";
import {
  LIVE_OFFER, OFFER_STATUS_LABELS, REASON_LABELS, REQUISITION_STATUS_LABELS, STAGE_LABELS, STAGE_TRANSITIONS, assertAnyAccess, isStage, recruitViewer, remainingHeadcount,
  type RecruitViewer, type Stage,
} from "@/lib/recruitment";

/** Every tenant role except labour-provider logins; permissions decide the rest. */
export async function recruitmentSession() {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const viewer = await recruitViewer(session);
  assertAnyAccess(viewer);
  return { session, viewer };
}

export const idSchema = z.string().trim().min(1).max(64);
export const optionalId = idSchema.nullable().optional().transform((value) => value || null);
export const money = z.number().finite().nonnegative().max(1_000_000_000);
export const dateOnly = dateOnlySchema.transform((value) => parseDateOnly(value)!);
export const reasonSchema = z.string().trim().min(5, "Reason must be at least 5 characters").max(1000);
/** Resume link; a file can also be uploaded to the documents store (ownerKind CANDIDATE). */
export const resumeUrlSchema = z.string().trim().max(500).url("Resume link must be a full URL")
  .refine((value) => /^https?:\/\//i.test(value), "Resume link must start with http:// or https://");

export const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value.toString()));

/** Display names for user ids of the viewer's company. */
export async function peopleNames(viewer: RecruitViewer, ids: (string | null | undefined)[]) {
  const people = await approvalPeople(viewer.session.companyId, ids);
  return (id: string | null | undefined) => (id ? people[id]?.name ?? null : null);
}

/** Names of departments, designations and plants of the company. */
export async function orgNames(companyId: string) {
  const [departments, designations, locations] = await Promise.all([
    db.department.findMany({ where: { companyId }, select: { id: true, name: true, locationId: true }, orderBy: { name: "asc" } }),
    db.designation.findMany({ where: { companyId }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
    db.location.findMany({ where: { companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const department = new Map(departments.map((d) => [d.id, d.name]));
  const designation = new Map(designations.map((d) => [d.id, d.title]));
  const location = new Map(locations.map((l) => [l.id, l.name]));
  return {
    departments, designations, locations,
    name: {
      department: (id: string | null | undefined) => (id ? department.get(id) ?? null : null),
      designation: (id: string | null | undefined) => (id ? designation.get(id) ?? null : null),
      location: (id: string | null | undefined) => (id ? location.get(id) ?? null : null),
    },
  };
}

/** Plants the viewer may pick (all of the company when unrestricted). */
export function plantOptions(viewer: RecruitViewer, locations: { id: string; name: string }[], plants = viewer.plants) {
  return plants ? locations.filter((l) => plants.includes(l.id)) : locations;
}

// ---------- Requisitions ----------

type RequisitionRow = Prisma.JobRequisitionGetPayload<{ include: { openings: { select: { id: true; isOpen: true; openings: true } } } }>;

export async function serializeRequisitions(viewer: RecruitViewer, rows: RequisitionRow[]) {
  const { companyId, sub, role } = viewer.session;
  const org = await orgNames(companyId);
  const nameOf = await peopleNames(viewer, rows.map((r) => r.requestedById));
  const replacedIds = [...new Set(rows.map((r) => r.replacesEmployeeId).filter((id): id is string => !!id))];
  const [replaced, approvals] = await Promise.all([
    replacedIds.length ? db.employee.findMany({ where: { companyId, id: { in: replacedIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } }) : [],
    db.approvalRequest.findMany({ where: { companyId, id: { in: rows.map((r) => r.approvalRequestId).filter((id): id is string => !!id) } }, select: { id: true, status: true, currentLevel: true } }),
  ]);
  return rows.map((row) => {
    const mine = row.requestedById === sub;
    const held = row.openings.filter((o) => o.isOpen).reduce((sum, o) => sum + o.openings, 0);
    const remaining = remainingHeadcount(row);
    const person = replaced.find((e) => e.id === row.replacesEmployeeId);
    const showBudget = viewer.showPay || mine;
    return {
      id: row.id, title: row.title, status: row.status, statusLabel: REQUISITION_STATUS_LABELS[row.status],
      reason: row.reason, reasonLabel: REASON_LABELS[row.reason], reasonNote: row.reasonNote,
      headcount: row.headcount, filledCount: row.filledCount, remaining, free: Math.max(0, remaining - held),
      employmentType: row.employmentType, neededBy: row.neededBy, createdAt: row.createdAt,
      departmentId: row.departmentId, department: org.name.department(row.departmentId),
      designationId: row.designationId, designation: org.name.designation(row.designationId),
      locationId: row.locationId, location: org.name.location(row.locationId),
      replaces: person ? { id: person.id, employeeCode: person.employeeCode, name: `${person.firstName} ${person.lastName}`.trim() } : null,
      budgetMonthlyMin: showBudget ? num(row.budgetMonthlyMin) : null, budgetMonthlyMax: showBudget ? num(row.budgetMonthlyMax) : null,
      requestedBy: nameOf(row.requestedById), mine,
      openings: row.openings.length, openOpenings: row.openings.filter((o) => o.isOpen).length,
      approval: approvals.find((a) => a.id === row.approvalRequestId) ?? null,
      canSubmit: mine && row.status === "DRAFT",
      canCancel: (row.status === "DRAFT" && (mine || viewer.canManage)) || (row.status === "PENDING" && (mine || role === "ADMIN")) || (row.status === "APPROVED" && viewer.canManage && row.filledCount === 0),
      canClose: row.status === "APPROVED" && viewer.canManage,
      canOpen: row.status === "APPROVED" && viewer.canManage && remaining - held > 0,
    };
  });
}

// ---------- Candidates ----------

export const applicationInclude = {
  opening: { select: { id: true, title: true, locationId: true, isOpen: true } },
  interviews: { select: { id: true, round: true, result: true, scheduledAt: true, rating: true }, orderBy: { round: "asc" } },
  offers: { where: { status: { in: LIVE_OFFER } }, select: { id: true, status: true }, take: 1 },
} satisfies Prisma.JobApplicationInclude;

type ApplicationRow = Prisma.JobApplicationGetPayload<{ include: typeof applicationInclude }>;

export function serializeApplication(viewer: RecruitViewer, row: ApplicationRow) {
  const stage = (isStage(row.stage) ? row.stage : "APPLIED") as Stage;
  const live = row.offers[0] ?? null;
  return {
    id: row.id, candidateName: row.candidateName, email: row.email, phone: row.phone, source: row.source,
    stage, stageLabel: STAGE_LABELS[stage], rating: row.rating, notes: row.notes, appliedAt: row.appliedAt,
    noticeDays: row.noticeDays, resumeUrl: row.resumeUrl, rejectReason: row.rejectReason, employeeId: row.employeeId,
    // Uploaded resume (an encrypted Document, ownerKind CANDIDATE): download via /api/documents?id=.
    resumeDocumentId: row.resumeDocumentId ?? null, canUploadResume: viewer.canManage && stage !== "HIRED",
    currentCtc: viewer.showPay ? num(row.currentCtc) : null, expectedCtc: viewer.showPay ? num(row.expectedCtc) : null,
    opening: { id: row.opening.id, title: row.opening.title, isOpen: row.opening.isOpen },
    interviews: row.interviews.map((i) => ({ id: i.id, round: i.round, result: i.result, scheduledAt: i.scheduledAt, rating: i.rating })),
    liveOffer: live ? { id: live.id, status: live.status } : null,
    nextStages: viewer.canManage && !live ? STAGE_TRANSITIONS[stage] : [],
    canOffer: viewer.canManage && !live && (stage === "INTERVIEW" || stage === "OFFER"),
  };
}

// ---------- Offers ----------

export const offerInclude = {
  application: { select: { id: true, candidateName: true, email: true, phone: true, stage: true, opening: { select: { id: true, title: true, requisitionId: true } } } },
} satisfies Prisma.OfferInclude;

type OfferRow = Prisma.OfferGetPayload<{ include: typeof offerInclude }>;

/** Offers with pay: callers have checked viewer.canSeeOffers. */
export async function serializeOffer(viewer: RecruitViewer, rows: OfferRow[], org: Awaited<ReturnType<typeof orgNames>>) {
  const { companyId, sub, role } = viewer.session;
  const [structures, approvals, letters] = await Promise.all([
    db.salaryStructure.findMany({ where: { companyId, id: { in: rows.map((r) => r.structureId).filter((id): id is string => !!id) } }, select: { id: true, name: true } }),
    db.approvalRequest.findMany({ where: { companyId, id: { in: rows.map((r) => r.approvalRequestId).filter((id): id is string => !!id) } }, select: { id: true, status: true, currentLevel: true } }),
    db.issuedLetter.findMany({ where: { companyId, id: { in: rows.map((r) => r.letterId).filter((id): id is string => !!id) } }, select: { id: true, refNo: true, issuedOn: true } }),
  ]);
  const nameOf = await peopleNames(viewer, rows.map((r) => r.createdById));
  return rows.map((row) => ({
    id: row.id, status: row.status, statusLabel: OFFER_STATUS_LABELS[row.status],
    candidate: { applicationId: row.application.id, name: row.application.candidateName, email: row.application.email, phone: row.application.phone, stage: row.application.stage },
    opening: { id: row.application.opening.id, title: row.application.opening.title },
    designationId: row.designationId, designation: org.name.designation(row.designationId),
    departmentId: row.departmentId, department: org.name.department(row.departmentId),
    locationId: row.locationId, location: org.name.location(row.locationId),
    structure: structures.find((s) => s.id === row.structureId)?.name ?? null,
    basicMonthly: num(row.basicMonthly), ctcAnnual: num(row.ctcAnnual),
    joiningDate: row.joiningDate, expiresOn: row.expiresOn, decidedAt: row.decidedAt, declineReason: row.declineReason,
    createdAt: row.createdAt, createdBy: nameOf(row.createdById), employeeId: row.employeeId,
    approval: approvals.find((a) => a.id === row.approvalRequestId) ?? null,
    letter: letters.find((l) => l.id === row.letterId) ?? null,
    actions: viewer.canManage ? offerActions(row.status, row.createdById === sub || role === "ADMIN") : [],
  }));
}

/** Buttons the page shows for an offer. */
export function offerActions(status: OfferStatus, canCancelApproval: boolean): string[] {
  switch (status) {
    case "DRAFT": return ["submit", "withdraw"];
    case "PENDING": return canCancelApproval ? ["withdraw"] : [];
    case "APPROVED": return ["send", "accept", "decline", "withdraw"];
    case "SENT": return ["accept", "decline", "withdraw"];
    case "ACCEPTED": return ["convert", "withdraw"];
    default: return [];
  }
}
