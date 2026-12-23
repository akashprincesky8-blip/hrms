import type { PermissionScope, Prisma } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { startApproval } from "./approvals";
import { notifyEmployee, personName } from "./notify";
import { plantIdsFor } from "./plant-scope";
import { addCalendarDays } from "./utils";
import { dayOf, isoDay } from "./expiry-alerts";

/**
 * Training: programmes, scheduled sessions, assignments (one row per
 * employee and programme, reused across retraining cycles) and certificates
 * (full history; at most one current row per employee and programme, enforced
 * by the TrainingCertificate_one_current partial index).
 *
 * Assignment status:
 *   NOMINATED  a manager's nomination waiting for TRAINING_NOMINATION approval
 *   ASSIGNED   to attend (HR assigned it, or the nomination was approved, or
 *              it was re-opened for retraining); sessionId = booked seat
 *   COMPLETED  passed; the current certificate was issued
 *   FAILED     attended and failed; HR re-books a session
 *   ABSENT     booked but did not attend; HR re-books a session
 *   REJECTED / CANCELLED  closed; a new nomination or assignment reuses the row
 *
 * Validity, plant and skill come from the programme (validityMonths,
 * locationId, skillId); lead times for "retraining due" from the company's
 * alert policy (see expiry-alerts.ts). Nothing here is a fixed company rule.
 */

type Tx = Prisma.TransactionClient;

export const TRAINING_ENTITY = "TrainingAssignment";
export const TRAINING_MODULE = "TRAINING_NOMINATION";
export const TRAINING_LINK = "/training?tab=mine";

export const ASSIGNMENT_STATUSES = ["NOMINATED", "ASSIGNED", "COMPLETED", "FAILED", "ABSENT", "REJECTED", "CANCELLED"] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];
/** Still needs training (HR may book or re-book a session). */
export const OPEN_STATUSES: AssignmentStatus[] = ["ASSIGNED", "FAILED", "ABSENT"];
/** Statuses that hold a seat in their session. */
export const SEAT_STATUSES: AssignmentStatus[] = ["NOMINATED", "ASSIGNED", "COMPLETED", "FAILED", "ABSENT"];
/** Closed rows a new assignment or nomination may reuse. */
export const REUSABLE_STATUSES: AssignmentStatus[] = ["REJECTED", "CANCELLED"];

export const SESSION_STATUSES = ["SCHEDULED", "COMPLETED", "CANCELLED"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const SKILL_CATEGORIES = ["MACHINE_OPS", "SAFETY", "QUALITY", "IT", "SOFT", "GENERAL"] as const;
export const MIN_SKILL_LEVEL = 1;
export const MAX_SKILL_LEVEL = 5;

export type Actor = { sub: string; role: string; companyId: string; employeeId?: string | null };

// ---------------------------------------------------------------------------
// Pure helpers

/** `date` plus whole calendar months, clamped to the last day of a shorter month (31 Jan + 1 = 28/29 Feb). */
export function addMonthsDateOnly(date: Date, months: number): Date {
  const d = dayOf(date);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return target;
}

/** Expiry of a certificate: certifiedOn + the programme's validity, or null when it never lapses. */
export function certificateExpiry(certifiedOn: Date, validityMonths: number | null | undefined): Date | null {
  return validityMonths && validityMonths > 0 ? addMonthsDateOnly(certifiedOn, validityMonths) : null;
}

export type CertificateState = "VALID" | "DUE" | "EXPIRED" | "SUPERSEDED";
/** VALID, DUE (within `leadDays` of expiry), EXPIRED (after the expiry day) or SUPERSEDED. */
export function certificateState(cert: { expiresOn: Date | null; supersededAt?: Date | null }, on: Date, leadDays: number): CertificateState {
  if (cert.supersededAt) return "SUPERSEDED";
  if (!cert.expiresOn) return "VALID";
  const days = Math.round((dayOf(cert.expiresOn).getTime() - dayOf(on).getTime()) / 86_400_000);
  return days < 0 ? "EXPIRED" : days <= leadDays ? "DUE" : "VALID";
}

/** Whether the current certificate is close enough to expiry (or past it) to reopen training. */
export function retrainingDue(cert: { expiresOn: Date | null } | null, on: Date, leadDays: number): boolean {
  return !!cert?.expiresOn && dayOf(cert.expiresOn).getTime() <= addCalendarDays(dayOf(on), leadDays).getTime();
}

/** Programme applies to the employee: company-wide, or the employee's plant. */
export const programApplies = (program: { locationId: string | null }, employee: { locationId: string | null }) =>
  !program.locationId || program.locationId === employee.locationId;

export interface ComplianceEmployee { id: string; employeeCode: string; firstName: string; lastName: string; locationId: string | null; departmentId: string | null }
export interface ComplianceProgram { id: string; title: string; locationId: string | null; validityMonths: number | null }
export interface ComplianceCert { employeeId: string; programId: string; expiresOn: Date | null; certifiedOn: Date }
export interface ComplianceAssignment { employeeId: string; programId: string; status: string; dueDate: Date | null; sessionId: string | null }
export type GapState = "MISSING" | "EXPIRED";

/**
 * Mandatory programmes vs. current certificates. An employee is compliant
 * with a programme that applies to them when they hold a current certificate
 * that has not expired on `on`; otherwise they are a gap (MISSING or EXPIRED).
 */
export function complianceGaps(programs: ComplianceProgram[], employees: ComplianceEmployee[], certs: ComplianceCert[], assignments: ComplianceAssignment[], on: Date) {
  const cert = new Map(certs.map((c) => [`${c.employeeId}:${c.programId}`, c]));
  const assignment = new Map(assignments.map((a) => [`${a.employeeId}:${a.programId}`, a]));
  const today = dayOf(on).getTime();
  const gaps: { employee: ComplianceEmployee; program: ComplianceProgram; state: GapState; expiresOn: string | null; assignment: { status: string; dueDate: string | null; sessionId: string | null } | null }[] = [];
  const summary = programs.map((program) => {
    let required = 0, compliant = 0, missing = 0, expired = 0;
    for (const employee of employees) {
      if (!programApplies(program, employee)) continue;
      required++;
      const held = cert.get(`${employee.id}:${program.id}`);
      if (held && (!held.expiresOn || dayOf(held.expiresOn).getTime() >= today)) { compliant++; continue; }
      const state: GapState = held ? "EXPIRED" : "MISSING";
      if (held) expired++; else missing++;
      const a = assignment.get(`${employee.id}:${program.id}`);
      gaps.push({ employee, program, state, expiresOn: held?.expiresOn ? isoDay(held.expiresOn) : null, assignment: a ? { status: a.status, dueDate: a.dueDate ? isoDay(a.dueDate) : null, sessionId: a.sessionId } : null });
    }
    return { id: program.id, title: program.title, locationId: program.locationId, required, compliant, missing, expired, percent: required ? Math.round((compliant / required) * 100) : 100 };
  });
  return { summary, gaps };
}

export interface MatrixSkill { id: string; name: string; category: string; targetLevel: number }
export interface MatrixLevel { employeeId: string; skillId: string; level: number; expiryAt: Date | null; certifiedAt: Date | null }

/**
 * Skill matrix with gaps against each skill's targetLevel. A missing or
 * expired level counts as 0. Groups are departments or plants.
 */
export function skillMatrix(skills: MatrixSkill[], employees: ComplianceEmployee[], levels: MatrixLevel[], on: Date, groupBy: "department" | "plant", groupNames: Map<string, string>) {
  const byKey = new Map(levels.map((l) => [`${l.employeeId}:${l.skillId}`, l]));
  const today = dayOf(on).getTime();
  const effective = (employeeId: string, skillId: string) => {
    const l = byKey.get(`${employeeId}:${skillId}`);
    if (!l) return { level: 0, expired: false, raw: null as MatrixLevel | null };
    const expired = !!l.expiryAt && dayOf(l.expiryAt).getTime() < today;
    return { level: expired ? 0 : l.level, expired, raw: l };
  };
  const rows = employees.map((employee) => ({
    employee,
    cells: skills.map((skill) => {
      const e = effective(employee.id, skill.id);
      return { skillId: skill.id, level: e.raw?.level ?? null, effective: e.level, expired: e.expired, expiryAt: e.raw?.expiryAt ? isoDay(e.raw.expiryAt) : null, gap: Math.max(0, skill.targetLevel - e.level) };
    }),
  }));
  const groups = new Map<string, ComplianceEmployee[]>();
  for (const employee of employees) {
    const key = (groupBy === "department" ? employee.departmentId : employee.locationId) ?? "";
    groups.set(key, [...(groups.get(key) ?? []), employee]);
  }
  const gaps = [...groups.entries()].map(([key, members]) => ({
    groupId: key || null,
    groupName: key ? groupNames.get(key) ?? "Unknown" : groupBy === "department" ? "No department" : "No plant",
    employees: members.length,
    skills: skills.map((skill) => {
      const values = members.map((m) => effective(m.id, skill.id).level);
      const below = values.filter((v) => v < skill.targetLevel).length;
      return {
        skillId: skill.id, targetLevel: skill.targetLevel, belowTarget: below, atTarget: members.length - below,
        averageLevel: values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : 0,
        totalGap: values.reduce((sum, v) => sum + Math.max(0, skill.targetLevel - v), 0),
      };
    }),
  })).sort((a, b) => a.groupName.localeCompare(b.groupName));
  return { rows, gaps };
}

// ---------------------------------------------------------------------------
// Scope

/**
 * Plants a `training.manage` holder may schedule sessions for: null = every
 * plant. PLANT scope without plant rows = the user's own plant.
 */
export async function managedPlantIds(session: Actor, scope: PermissionScope): Promise<string[] | null> {
  const ids = await plantIdsFor(session);
  if (scope === "COMPANY") return ids;
  if (scope !== "PLANT") return [];
  if (ids) return ids;
  if (!session.employeeId) return [];
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId ? [own.locationId] : [];
}

/** Sessions the viewer may see: every session, or those at their plants plus plant-less ones. */
export async function sessionWhere(session: Actor): Promise<Prisma.TrainingSessionWhereInput> {
  const ids = await plantIdsFor(session);
  return ids ? { companyId: session.companyId, OR: [{ locationId: null }, { locationId: { in: ids } }] } : { companyId: session.companyId };
}

// ---------------------------------------------------------------------------
// Locks and loaders

async function lockAssignment(tx: Tx, id: string, companyId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM "TrainingAssignment" a JOIN "TrainingProgram" p ON p.id = a."programId"
    WHERE a.id = ${id} AND p."companyId" = ${companyId} FOR UPDATE OF a`;
  if (!rows.length) throw new ApiError(404, "Training assignment not found");
  const row = await tx.trainingAssignment.findUniqueOrThrow({
    where: { id },
    include: {
      program: true,
      employee: { select: { id: true, companyId: true, employeeCode: true, firstName: true, lastName: true, status: true, locationId: true, departmentId: true, userId: true } },
    },
  });
  if (row.employee.companyId !== companyId) throw new ApiError(404, "Training assignment not found");
  return row;
}
export type LockedAssignment = Awaited<ReturnType<typeof lockAssignment>>;
export { lockAssignment };

/**
 * Lock a session and check one more seat may be taken in it by `employee`:
 * same programme, still scheduled (and not over unless `allowPast`), the
 * employee at the session's plant, capacity left.
 */
export async function assertSeat(tx: Tx, input: { companyId: string; sessionId: string; programId: string; employee: { id: string; locationId: string | null }; excludeAssignmentId?: string; allowPast?: boolean }) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "TrainingSession" WHERE id = ${input.sessionId} AND "companyId" = ${input.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Training session not found");
  const session = await tx.trainingSession.findUniqueOrThrow({ where: { id: input.sessionId } });
  if (session.programId !== input.programId) throw new ApiError(409, "That session is for a different programme");
  if (session.status !== "SCHEDULED") throw new ApiError(409, "That session is not open for booking");
  if (!input.allowPast && session.endsAt < new Date()) throw new ApiError(409, "That session is already over");
  if (session.locationId && session.locationId !== input.employee.locationId) throw new ApiError(409, "That session is for another plant");
  const taken = await tx.trainingAssignment.count({ where: { sessionId: session.id, status: { in: SEAT_STATUSES }, ...(input.excludeAssignmentId ? { id: { not: input.excludeAssignmentId } } : {}) } });
  if (taken >= session.capacity) throw new ApiError(409, "That session is full");
  return session;
}

// ---------------------------------------------------------------------------
// Assign / nominate

export interface AssignInput {
  programId: string;
  employeeId: string;
  sessionId?: string | null;
  dueDate?: Date | null;
  /** true: HR assigns directly (ASSIGNED). false: a nomination that goes to approval (NOMINATED). */
  direct: boolean;
}

/**
 * Assign or nominate one employee (caller has checked they are in scope).
 * Reuses a REJECTED/CANCELLED row; refuses when the employee is already
 * nominated, assigned or certified (a certified employee is re-opened through
 * retraining instead).
 */
export async function assignTraining(tx: Tx, actor: Actor, input: AssignInput) {
  const program = await tx.trainingProgram.findFirst({ where: { id: input.programId, companyId: actor.companyId } });
  if (!program) throw new ApiError(404, "Programme not found");
  if (!program.isActive) throw new ApiError(409, "This programme is inactive");
  const employee = await tx.employee.findFirst({ where: { id: input.employeeId, companyId: actor.companyId }, select: { id: true, firstName: true, lastName: true, status: true, locationId: true } });
  if (!employee) throw new ApiError(404, "Employee not found");
  if (employee.status === "EXITED") throw new ApiError(409, `${personName(employee)} has exited`);
  if (!programApplies(program, employee)) throw new ApiError(409, `${program.title} is for another plant`);
  if (!input.direct && employee.id === actor.employeeId) throw new ApiError(403, "You cannot nominate yourself");

  // Serialise per employee and programme (the unique row may not exist yet).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`training:${program.id}:${employee.id}`}))`;
  const existing = await tx.trainingAssignment.findUnique({ where: { programId_employeeId: { programId: program.id, employeeId: employee.id } } });
  if (existing && !REUSABLE_STATUSES.includes(existing.status as AssignmentStatus)) {
    const why = existing.status === "COMPLETED" ? "already holds this certification; reopen it for retraining when it is due" : existing.status === "NOMINATED" ? "is already nominated" : "is already assigned";
    throw new ApiError(409, `${personName(employee)} ${why}`);
  }
  if (input.sessionId) await assertSeat(tx, { companyId: actor.companyId, sessionId: input.sessionId, programId: program.id, employee, allowPast: input.direct });

  const status: AssignmentStatus = input.direct ? "ASSIGNED" : "NOMINATED";
  const data = {
    status, sessionId: input.sessionId ?? null, dueDate: input.dueDate ?? null, nominatedById: actor.sub, approvalRequestId: null,
    completedAt: null, attended: null, score: null,
  };
  let row = existing
    ? await tx.trainingAssignment.update({ where: { id: existing.id }, data })
    : await tx.trainingAssignment.create({ data: { ...data, programId: program.id, employeeId: employee.id } });

  if (!input.direct) {
    const approval = await startApproval(tx, {
      companyId: actor.companyId, module: TRAINING_MODULE, entityType: TRAINING_ENTITY, entityId: row.id,
      title: `Training nomination: ${personName(employee)} - ${program.title}`, requesterUserId: actor.sub, subjectEmployeeId: employee.id,
    });
    row = await tx.trainingAssignment.update({ where: { id: row.id }, data: { approvalRequestId: approval.id } });
  } else {
    await notifyEmployee(tx, actor.companyId, employee.id, { type: "TRAINING", title: `Training assigned: ${program.title}`.slice(0, 190), body: input.dueDate ? `Complete by ${isoDay(input.dueDate)}` : null, link: TRAINING_LINK });
  }
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: input.direct ? "TRAINING_ASSIGNED" : "TRAINING_NOMINATED", entity: TRAINING_ENTITY, entityId: row.id,
    meta: { programId: program.id, employeeId: employee.id, sessionId: row.sessionId, approvalRequestId: row.approvalRequestId, reused: !!existing },
  }, tx);
  return row;
}

/** Book (or clear) the session of an open assignment. */
export async function scheduleAssignment(tx: Tx, actor: Actor, assignmentId: string, sessionId: string | null) {
  const a = await lockAssignment(tx, assignmentId, actor.companyId);
  if (!OPEN_STATUSES.includes(a.status as AssignmentStatus)) throw new ApiError(409, a.status === "NOMINATED" ? "This nomination is waiting for approval" : "Only an open assignment can be scheduled");
  if (sessionId) await assertSeat(tx, { companyId: actor.companyId, sessionId, programId: a.programId, employee: a.employee, excludeAssignmentId: a.id, allowPast: true });
  const row = await tx.trainingAssignment.update({ where: { id: a.id }, data: { sessionId, status: "ASSIGNED", attended: null, score: null } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "TRAINING_SCHEDULED", entity: TRAINING_ENTITY, entityId: a.id, meta: { sessionId, from: a.sessionId, previousStatus: a.status } }, tx);
  if (sessionId) {
    const s = await tx.trainingSession.findUniqueOrThrow({ where: { id: sessionId } });
    await notifyEmployee(tx, actor.companyId, a.employeeId, { type: "TRAINING", title: `Training scheduled: ${a.program.title}`.slice(0, 190), body: `${s.startsAt.toISOString().slice(0, 16).replace("T", " ")} UTC${s.venue ? ` at ${s.venue}` : ""}`, link: TRAINING_LINK });
  }
  return row;
}

/** Close an open assignment (not a pending nomination: withdraw its approval instead). */
export async function cancelAssignment(tx: Tx, actor: Actor, assignmentId: string, reason: string) {
  const a = await lockAssignment(tx, assignmentId, actor.companyId);
  if (a.status === "NOMINATED") throw new ApiError(409, "This nomination is waiting for approval; cancel the approval request instead");
  if (!OPEN_STATUSES.includes(a.status as AssignmentStatus)) throw new ApiError(409, "Only an open assignment can be cancelled");
  const row = await tx.trainingAssignment.update({ where: { id: a.id }, data: { status: "CANCELLED", sessionId: null } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "TRAINING_ASSIGNMENT_CANCELLED", entity: TRAINING_ENTITY, entityId: a.id, meta: { reason, previousStatus: a.status } }, tx);
  return row;
}

// ---------------------------------------------------------------------------
// Results and certificates

export interface IssueInput {
  companyId: string;
  employeeId: string;
  programId: string;
  assignmentId?: string | null;
  sessionId?: string | null;
  certifiedOn: Date;
  certificateNo?: string | null;
  score?: number | null;
  documentId?: string | null;
  /** Skill level to record (1-5); default: the higher of the current level and the skill's target. */
  skillLevel?: number | null;
  issuedById: string;
}

/**
 * Issue the current certificate for an employee and programme: the previous
 * current one is superseded in the same transaction (history is kept), the
 * expiry is certifiedOn + validityMonths, and when the programme trains a
 * skill the employee's level, certifiedAt and expiryAt are updated.
 */
export async function issueCertificate(tx: Tx, input: IssueInput) {
  const program = await tx.trainingProgram.findFirst({ where: { id: input.programId, companyId: input.companyId } });
  if (!program) throw new ApiError(404, "Programme not found");
  if (input.documentId) {
    const doc = await tx.document.findFirst({ where: { id: input.documentId, employeeId: input.employeeId, employee: { companyId: input.companyId } }, select: { id: true, status: true } });
    if (!doc) throw new ApiError(404, "Certificate document not found for this employee");
    if (doc.status === "REJECTED") throw new ApiError(409, "That document was rejected");
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`training-cert:${input.employeeId}:${input.programId}`}))`;
  const certifiedOn = dayOf(input.certifiedOn);
  const expiresOn = certificateExpiry(certifiedOn, program.validityMonths);
  const superseded = await tx.trainingCertificate.updateMany({
    where: { companyId: input.companyId, employeeId: input.employeeId, programId: program.id, supersededAt: null },
    data: { supersededAt: new Date() },
  });
  let cert = await tx.trainingCertificate.create({
    data: {
      companyId: input.companyId, employeeId: input.employeeId, programId: program.id, assignmentId: input.assignmentId ?? null, sessionId: input.sessionId ?? null,
      certificateNo: input.certificateNo?.trim() || null, certifiedOn, expiresOn, score: input.score ?? null, documentId: input.documentId ?? null, issuedById: input.issuedById,
    },
  });
  if (!cert.certificateNo) {
    cert = await tx.trainingCertificate.update({ where: { id: cert.id }, data: { certificateNo: `TC-${isoDay(certifiedOn).replaceAll("-", "")}-${cert.id.slice(-6).toUpperCase()}` } });
  }

  let skill: { skillId: string; level: number } | null = null;
  if (program.skillId) {
    const s = await tx.skill.findFirst({ where: { id: program.skillId, companyId: input.companyId }, select: { id: true, targetLevel: true } });
    if (s) {
      const current = await tx.employeeSkill.findUnique({ where: { employeeId_skillId: { employeeId: input.employeeId, skillId: s.id } } });
      const level = clampLevel(input.skillLevel ?? Math.max(current?.level ?? 0, s.targetLevel));
      await tx.employeeSkill.upsert({
        where: { employeeId_skillId: { employeeId: input.employeeId, skillId: s.id } },
        create: { employeeId: input.employeeId, skillId: s.id, level, certifiedAt: certifiedOn, expiryAt: expiresOn },
        update: { level, certifiedAt: certifiedOn, expiryAt: expiresOn },
      });
      skill = { skillId: s.id, level };
    }
  }
  await writeAudit({
    companyId: input.companyId, userId: input.issuedById, action: "TRAINING_CERTIFICATE_ISSUED", entity: "TrainingCertificate", entityId: cert.id,
    meta: { programId: program.id, employeeId: input.employeeId, certifiedOn: isoDay(certifiedOn), expiresOn: expiresOn ? isoDay(expiresOn) : null, superseded: superseded.count, skill },
  }, tx);
  return cert;
}

export const clampLevel = (level: number) => Math.min(MAX_SKILL_LEVEL, Math.max(MIN_SKILL_LEVEL, Math.round(level)));

export interface ResultInput {
  attended: boolean;
  result?: "PASSED" | "FAILED" | null;
  score?: number | null;
  certifiedOn?: Date | null;
  certificateNo?: string | null;
  documentId?: string | null;
  skillLevel?: number | null;
}

/**
 * Record attendance and the result for one assignment. Not attended: ABSENT.
 * Attended without a result: stays ASSIGNED with attendance marked. FAILED:
 * FAILED with the score. PASSED: COMPLETED and a certificate is issued.
 * Nobody records their own result.
 */
export async function recordResult(tx: Tx, actor: Actor, assignmentId: string, input: ResultInput, today: Date, sessionId?: string) {
  const a = await lockAssignment(tx, assignmentId, actor.companyId);
  if (sessionId && a.sessionId !== sessionId) throw new ApiError(409, `${personName(a.employee)} is not booked in this session`);
  if (a.employeeId === actor.employeeId) throw new ApiError(403, "You cannot record your own training result");
  if (a.status === "NOMINATED") throw new ApiError(409, "This nomination is waiting for approval");
  if (a.status === "COMPLETED") throw new ApiError(409, `${personName(a.employee)} has already passed; the certificate is issued`);
  if (!OPEN_STATUSES.includes(a.status as AssignmentStatus)) throw new ApiError(409, "This assignment is closed");
  if (!input.attended && input.result) throw new ApiError(400, "Only an attendee can pass or fail");
  const certifiedOn = dayOf(input.certifiedOn ?? today);
  if (certifiedOn > dayOf(today)) throw new ApiError(400, "The certification date cannot be in the future");

  const status: AssignmentStatus = !input.attended ? "ABSENT" : input.result === "PASSED" ? "COMPLETED" : input.result === "FAILED" ? "FAILED" : "ASSIGNED";
  const row = await tx.trainingAssignment.update({
    where: { id: a.id },
    data: { attended: input.attended, status, score: input.attended ? input.score ?? null : null, completedAt: status === "COMPLETED" ? new Date() : null },
  });
  let certificate = null;
  if (status === "COMPLETED") {
    certificate = await issueCertificate(tx, {
      companyId: actor.companyId, employeeId: a.employeeId, programId: a.programId, assignmentId: a.id, sessionId: a.sessionId,
      certifiedOn, certificateNo: input.certificateNo, score: input.score ?? null, documentId: input.documentId, skillLevel: input.skillLevel, issuedById: actor.sub,
    });
  }
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "TRAINING_RESULT_RECORDED", entity: TRAINING_ENTITY, entityId: a.id, meta: { attended: input.attended, result: input.result ?? null, status, certificateId: certificate?.id ?? null } }, tx);
  if (status === "COMPLETED" || status === "FAILED") {
    await notifyEmployee(tx, actor.companyId, a.employeeId, {
      type: "TRAINING", link: TRAINING_LINK,
      title: `${status === "COMPLETED" ? "Training passed" : "Training not passed"}: ${a.program.title}`.slice(0, 190),
      body: certificate ? `Certificate ${certificate.certificateNo}${certificate.expiresOn ? `, valid until ${isoDay(certificate.expiresOn)}` : ""}` : "HR will book you on another session",
    });
  }
  return { assignment: row, certificate };
}

/**
 * Re-open a completed assignment for retraining once its current certificate
 * is due (within `leadDays`) or expired. The certificate stays as history and
 * stays current until the new one supersedes it.
 */
export async function reopenForRetraining(tx: Tx, actor: Actor, assignmentId: string, opts: { on: Date; leadDays: number; dueDate?: Date | null }) {
  const a = await lockAssignment(tx, assignmentId, actor.companyId);
  if (a.status !== "COMPLETED") throw new ApiError(409, "Only a completed training can be reopened for retraining");
  if (a.employee.status === "EXITED") throw new ApiError(409, `${personName(a.employee)} has exited`);
  const cert = await tx.trainingCertificate.findFirst({ where: { companyId: actor.companyId, employeeId: a.employeeId, programId: a.programId, supersededAt: null } });
  if (!retrainingDue(cert, opts.on, opts.leadDays)) {
    throw new ApiError(409, cert?.expiresOn
      ? `The certificate is valid until ${isoDay(cert.expiresOn)}; retraining opens ${opts.leadDays} days before expiry`
      : "This certificate does not expire");
  }
  const row = await tx.trainingAssignment.update({
    where: { id: a.id },
    data: { status: "ASSIGNED", completedAt: null, attended: null, score: null, sessionId: null, approvalRequestId: null, nominatedById: actor.sub, dueDate: opts.dueDate ?? cert!.expiresOn },
  });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "TRAINING_RETRAIN_OPENED", entity: TRAINING_ENTITY, entityId: a.id, meta: { certificateId: cert!.id, expiresOn: isoDay(cert!.expiresOn!) } }, tx);
  await notifyEmployee(tx, actor.companyId, a.employeeId, { type: "TRAINING", title: `Refresher training due: ${a.program.title}`.slice(0, 190), body: `Your certificate expires on ${isoDay(cert!.expiresOn!)}`, link: TRAINING_LINK });
  return row;
}

/** Completed assignments in scope whose current certificate is due for retraining. */
export async function retrainCandidates(client: Pick<Tx, "trainingCertificate" | "trainingAssignment">, companyId: string, employeeWhere: Prisma.EmployeeWhereInput, on: Date, leadDays: number, programId?: string) {
  const certs = await client.trainingCertificate.findMany({
    where: { companyId, supersededAt: null, expiresOn: { not: null, lte: addCalendarDays(dayOf(on), leadDays) }, employee: { AND: [{ companyId, status: { not: "EXITED" } }, employeeWhere] }, ...(programId ? { programId } : {}) },
    select: { employeeId: true, programId: true },
    take: 5000,
  });
  if (!certs.length) return [];
  const rows = await client.trainingAssignment.findMany({
    where: { status: "COMPLETED", OR: certs.map((c) => ({ employeeId: c.employeeId, programId: c.programId })) },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Serialisation

export const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value));
export const day = (value: Date | null | undefined) => (value ? isoDay(value) : null);
