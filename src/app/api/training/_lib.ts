/**
 * Shared by the training routes (not a route file): access checks and
 * serialisers.
 *
 *   training.view      lists and certificates; OWN = self, TEAM = self and
 *                      direct reports, PLANT/COMPANY = HR (plant-narrowed)
 *   training.manage    programmes, sessions, direct assignment, results,
 *                      retraining, skills (HR); master data needs COMPANY
 *   training.nominate  managers nominate their team (goes to approval)
 */
import { z } from "zod";
import type { PermissionScope, Prisma, TrainingAssignment, TrainingCertificate, TrainingProgram, TrainingSession } from "@prisma/client";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/api";
import { permissionScope, requirePermission, type Permission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { companyToday } from "@/lib/approvals";
import { companyAlertPolicy } from "@/lib/expiry-alerts";
import { certificateState, day, MAX_SKILL_LEVEL, MIN_SKILL_LEVEL, num, SEAT_STATUSES, SKILL_CATEGORIES } from "@/lib/training";
import { zonedDateTimeToUtc } from "@/lib/utils";

export type Session = Awaited<ReturnType<typeof requireAuth>>;

/** Employee where-fragment for a permission held at `scope`, inside the company. */
export async function employeesIn(session: Session, scope: PermissionScope): Promise<Prisma.EmployeeWhereInput> {
  return allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope));
}

export async function access(session: Session, permission: Permission, min: PermissionScope = "OWN") {
  const scope = await requirePermission(session, permission, min);
  return { scope, employees: await employeesIn(session, scope) };
}

export async function optionalAccess(session: Session, permission: Permission) {
  const scope = await permissionScope(session, permission);
  return scope === "NONE" ? null : { scope, employees: await employeesIn(session, scope) };
}

/** Whether an employee is inside a where-fragment. */
export async function inScope(employeeId: string, where: Prisma.EmployeeWhereInput) {
  return !!(await db.employee.findFirst({ where: { AND: [{ id: employeeId }, where] }, select: { id: true } }));
}

/** Company calendar date and the certificate lead time (days) from the alert policy. */
export async function trainingClock(companyId: string) {
  const [today, policy] = await Promise.all([companyToday(db, companyId), companyAlertPolicy(db, companyId)]);
  return { today, leadDays: policy.certificates };
}

export const employeeSelect = {
  id: true, employeeCode: true, firstName: true, lastName: true, status: true, locationId: true, departmentId: true,
  department: { select: { id: true, name: true } }, location: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;
type EmployeeRow = Prisma.EmployeeGetPayload<{ select: typeof employeeSelect }>;

export const serializeEmployee = (e: EmployeeRow) => ({
  id: e.id, employeeCode: e.employeeCode, firstName: e.firstName, lastName: e.lastName, status: e.status,
  department: e.department, location: e.location,
});

export function serializeProgram(p: TrainingProgram) {
  return {
    id: p.id, title: p.title, category: p.category, description: p.description, durationHrs: p.durationHrs, isMandatory: p.isMandatory,
    validityMonths: p.validityMonths, skillId: p.skillId, provider: p.provider, locationId: p.locationId, isActive: p.isActive, createdAt: p.createdAt,
  };
}

export function serializeSession(s: TrainingSession, extra: { seatsTaken?: number; program?: { id: string; title: string } | null; location?: { id: string; name: string } | null } = {}) {
  return {
    id: s.id, programId: s.programId, locationId: s.locationId, startsAt: s.startsAt, endsAt: s.endsAt, venue: s.venue, trainer: s.trainer,
    capacity: s.capacity, status: s.status, createdAt: s.createdAt, ...extra,
    ...(extra.seatsTaken != null ? { seatsLeft: Math.max(0, s.capacity - extra.seatsTaken) } : {}),
  };
}

export function serializeAssignment(a: TrainingAssignment) {
  return {
    id: a.id, programId: a.programId, employeeId: a.employeeId, sessionId: a.sessionId, status: a.status, dueDate: day(a.dueDate),
    completedAt: a.completedAt, score: num(a.score), attended: a.attended, nominatedById: a.nominatedById, approvalRequestId: a.approvalRequestId, updatedAt: a.updatedAt,
  };
}

export function serializeCertificate(c: TrainingCertificate, on: Date, leadDays: number) {
  return {
    id: c.id, employeeId: c.employeeId, programId: c.programId, assignmentId: c.assignmentId, sessionId: c.sessionId, certificateNo: c.certificateNo,
    certifiedOn: day(c.certifiedOn), expiresOn: day(c.expiresOn), score: num(c.score), documentId: c.documentId, supersededAt: c.supersededAt,
    state: certificateState(c, on, leadDays), createdAt: c.createdAt,
  };
}

/** Plants and departments for filters, narrowed to the plants the viewer may see. */
export async function filterOptions(session: Session, plantIds: string[] | null) {
  const [locations, departments] = await Promise.all([
    db.location.findMany({ where: { companyId: session.companyId, ...(plantIds ? { id: { in: plantIds } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.department.findMany({ where: { companyId: session.companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  return { locations, departments };
}

export const programFields = {
  title: z.string().trim().min(2).max(160),
  category: z.string().trim().min(1).max(40).transform((v) => v.toUpperCase()),
  description: z.string().trim().max(2000).nullable(),
  durationHrs: z.number().int().min(1).max(2000),
  isMandatory: z.boolean(),
  validityMonths: z.number().int().min(1).max(240).nullable(),
  skillId: z.string().trim().min(1).max(64).nullable(),
  provider: z.string().trim().max(160).nullable(),
  locationId: z.string().trim().min(1).max(64).nullable(),
  isActive: z.boolean(),
};
export const programCreateSchema = z.object({
  ...programFields,
  category: programFields.category.optional(),
  description: programFields.description.optional(),
  durationHrs: programFields.durationHrs.optional(),
  isMandatory: programFields.isMandatory.default(false),
  validityMonths: programFields.validityMonths.optional(),
  skillId: programFields.skillId.optional(),
  provider: programFields.provider.optional(),
  locationId: programFields.locationId.optional(),
  isActive: programFields.isActive.default(true),
});

/** The skill and plant a programme points at must belong to the company. */
export async function checkProgramRefs(companyId: string, d: { skillId?: string | null; locationId?: string | null }) {
  if (d.skillId && !(await db.skill.findFirst({ where: { id: d.skillId, companyId }, select: { id: true } }))) return "Skill not found";
  if (d.locationId && !(await db.location.findFirst({ where: { id: d.locationId, companyId }, select: { id: true } }))) return "Plant not found";
  return null;
}


/** Wall-clock "YYYY-MM-DDTHH:mm" in the company's timezone. */
export const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/, "Use date and time (YYYY-MM-DDTHH:mm)");
export function toInstant(value: string, timeZone: string): Date | null {
  const [date, time] = value.split("T");
  return zonedDateTimeToUtc(date, time, timeZone);
}

export const sessionFields = {
  programId: z.string().trim().min(1, "Choose a programme").max(64),
  locationId: z.string().trim().min(1).max(64).nullable(),
  startsAt: localDateTime,
  endsAt: localDateTime,
  venue: z.string().trim().max(200).nullable(),
  trainer: z.string().trim().max(160).nullable(),
  capacity: z.number().int().min(1).max(10000),
};

/** Seats held per session (see SEAT_STATUSES). */
export async function seatCounts(sessionIds: string[]) {
  if (!sessionIds.length) return new Map<string, number>();
  const rows = await db.trainingAssignment.groupBy({ by: ["sessionId"], where: { sessionId: { in: sessionIds }, status: { in: SEAT_STATUSES } }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.sessionId!, r._count._all]));
}

/** Attendance and result of one assignment. */
export const resultFields = {
  attended: z.boolean(),
  result: z.enum(["PASSED", "FAILED"]).nullable().optional(),
  score: z.number().min(0).max(999.99).nullable().optional(),
  certificateNo: z.string().trim().max(80).nullable().optional(),
  documentId: z.string().trim().min(1).max(64).nullable().optional(),
  skillLevel: z.number().int().min(1).max(5).nullable().optional(),
};

export const skillCreateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  category: z.enum(SKILL_CATEGORIES).optional(),
  targetLevel: z.number().int().min(MIN_SKILL_LEVEL).max(MAX_SKILL_LEVEL).optional(),
});
