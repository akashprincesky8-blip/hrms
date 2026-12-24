import type { ApprovalRequest, Employee, Prisma, Separation, SeparationType } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { remainingApprovers, readSteps, stepAt, systemCancelApproval, startApproval } from "../approvals";
import { writeAudit } from "../audit";
import { notifyEmployee, notifyUsers, personName } from "../notify";
import { recomputeCarryForward, releaseCompOffCredits } from "../leave";
// Modules whose pending requests an exit cancels: their handlers must be registered here.
import "./shift-swap";
import "./training-nomination";
import "./benefit-enrolment";
import "./visitor-pass";
import "./vehicle-pass";
import {
  OPEN_STAGES, companyDay, exitEmployee, expectedLastDay, lastWorkingDay, lifecycleStatus, noticeShortfallDays, pickSeparation, recordStatusChange,
  type Lifecycle,
} from "../lifecycle";
import { addCalendarDays, parseDateOnly } from "../utils";

/**
 * Separation (exit) workflow.
 *
 *   RESIGNATION (employee) or TERMINATION / RETIREMENT / END_OF_CONTRACT /
 *   DEATH / MUTUAL (HR/ADMIN): REQUESTED + SEPARATION approval
 *     approved  -> NOTICE (noticeStart, expectedLastDay)
 *     rejected / cancelled -> WITHDRAWN
 *   NOTICE -> relieve (HR/ADMIN, actual last day <= today) -> RELIEVED:
 *     the employee is EXITED exactly like the administrator exit.
 *   RELIEVED -> CLOSED when the full and final settlement is paid/recovered.
 *
 *   ABSCONDING (HR/ADMIN only, never automatic): opened with absentSince,
 *   notices are recorded (first, second, final/show-cause); declaring needs
 *   at least two notices and an ABSCONDING approval, whose approval relieves
 *   the employee (actual last day = absentSince - 1 or the day HR chose).
 *   Rejection or cancellation leaves the case open; the worker returning is
 *   a withdrawal.
 *
 * stepsJson is the case timeline: [{ step, on, by, at, ref?, note?, ... }].
 */

type Tx = Prisma.TransactionClient;

export const SEPARATION_ENTITY = "Separation";
export const SEPARATION_LINK = "/separations";
export const HR_TYPES = ["TERMINATION", "RETIREMENT", "END_OF_CONTRACT", "DEATH", "MUTUAL"] as const satisfies readonly SeparationType[];
export const NOTICE_STEPS = ["FIRST_NOTICE", "SECOND_NOTICE", "FINAL_NOTICE"] as const;
export type NoticeStep = (typeof NOTICE_STEPS)[number];

export const TYPE_LABELS: Record<SeparationType, string> = {
  RESIGNATION: "Resignation", TERMINATION: "Termination", RETIREMENT: "Retirement", ABSCONDING: "Absconding",
  END_OF_CONTRACT: "End of contract", DEATH: "Death", MUTUAL: "Mutual separation",
};

export interface TimelineStep {
  step: string;
  /** Calendar date the step applies to (YYYY-MM-DD). */
  on: string;
  /** User id of whoever recorded it (null for the system applying an approval). */
  by: string | null;
  /** When it was recorded. */
  at: string;
  ref?: string;
  note?: string;
  lastDay?: string;
  requestedLastDay?: string;
  noticeDays?: number;
  noticeWaivedDays?: number;
  /** REQUESTED without a contractual notice period: HR must enter one before approval. */
  noticeDaysPending?: boolean;
  approvalRequestId?: string;
  exitCaseId?: string;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);

export function readTimeline(json: Prisma.JsonValue | null | undefined): TimelineStep[] {
  return Array.isArray(json) ? (json as unknown as TimelineStep[]).filter((s) => s && typeof s === "object" && typeof s.step === "string") : [];
}

function appendStep(json: Prisma.JsonValue | null | undefined, step: Omit<TimelineStep, "at">): Prisma.InputJsonArray {
  return [...readTimeline(json), { ...step, at: new Date().toISOString() }] as unknown as Prisma.InputJsonArray;
}

export function noticesOf(separation: Pick<Separation, "stepsJson">): TimelineStep[] {
  return readTimeline(separation.stepsJson).filter((s) => (NOTICE_STEPS as readonly string[]).includes(s.step));
}

/** Notice days still unknown: a resignation filed without a contractual notice period and no HR entry since. */
export function noticeDaysPending(separation: Pick<Separation, "stepsJson">): boolean {
  let pending = false;
  for (const step of readTimeline(separation.stepsJson)) {
    if (step.noticeDaysPending) pending = true;
    if (step.step === "NOTICE_TERMS" && step.noticeDays != null) pending = false;
  }
  return pending;
}

export function shortfallOf(separation: Pick<Separation, "noticeStart" | "noticeDays" | "noticeWaivedDays" | "actualLastDay">) {
  return noticeShortfallDays({ noticeStart: separation.noticeStart, noticeDays: separation.noticeDays, waived: separation.noticeWaivedDays, actualLastDay: separation.actualLastDay });
}

async function lockSeparation(tx: Tx, id: string, companyId: string): Promise<Separation & { employee: Employee & { user: { id: string; role: string; isActive: boolean } | null } }> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM Separation WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Separation not found");
  return tx.separation.findUniqueOrThrow({ where: { id }, include: { employee: { include: { user: { select: { id: true, role: true, isActive: true } } } } } });
}

/** Lifecycle-only history row (status unchanged), written when the lifecycle moves. */
async function recordLifecycle(tx: Tx, input: { companyId: string; employee: Pick<Employee, "id" | "status">; before: Lifecycle; effectiveOn: Date; reason: string; by: string | null }) {
  const rows = await tx.separation.findMany({ where: { employeeId: input.employee.id, stage: { in: ["REQUESTED", "NOTICE", "RELIEVED", "CLOSED"] } }, select: { type: true, stage: true, actualLastDay: true, createdAt: true } });
  const after = lifecycleStatus(input.employee, pickSeparation(rows));
  if (after === input.before) return;
  await recordStatusChange(tx, { companyId: input.companyId, employeeId: input.employee.id, fromStatus: input.employee.status, toStatus: input.employee.status,
    effectiveOn: input.effectiveOn, reason: input.reason, changedById: input.by, lifecycle: after });
}

async function currentLifecycle(tx: Tx, employee: Pick<Employee, "id" | "status">): Promise<Lifecycle> {
  const rows = await tx.separation.findMany({ where: { employeeId: employee.id, stage: { in: ["REQUESTED", "NOTICE", "RELIEVED", "CLOSED"] } }, select: { type: true, stage: true, actualLastDay: true, createdAt: true } });
  return lifecycleStatus(employee, pickSeparation(rows));
}

function openClash(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This employee already has an open separation");
  throw error;
}

export type Actor = { sub: string; role: string; companyId: string; employeeId?: string | null };

// ---------- Create ----------

export async function createSeparation(tx: Tx, actor: Actor, input: {
  employeeId: string; type: SeparationType; reason: string;
  noticeDays?: number | null; noticeStart?: string | null; requestedLastDay?: string | null; absentSince?: string | null;
}) {
  const { companyId } = actor;
  await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${input.employeeId} AND companyId = ${companyId} FOR UPDATE`;
  const employee = await tx.employee.findFirst({ where: { id: input.employeeId, companyId }, include: { user: { select: { role: true } } } });
  if (!employee) throw new ApiError(404, "Employee not found");
  if (employee.status === "EXITED") throw new ApiError(409, "This employee has already exited");
  if (await tx.separation.findFirst({ where: { employeeId: employee.id, stage: { in: OPEN_STAGES } }, select: { id: true } })) {
    throw new ApiError(409, "This employee already has an open separation");
  }
  const today = await companyDay(companyId, tx);
  const before = await currentLifecycle(tx, employee);
  const self = input.type === "RESIGNATION";
  if (self && actor.employeeId !== employee.id) throw new ApiError(403, "A resignation is submitted by the employee themself");
  if (!self) {
    if (actor.employeeId === employee.id || employee.userId === actor.sub) throw new ApiError(403, "You cannot start a separation for your own record; ask another HR user or administrator");
    if (actor.role !== "ADMIN" && employee.user?.role === "ADMIN") throw new ApiError(403, "Only an administrator can start a separation for an administrator");
  }
  const name = `${personName(employee)} (${employee.employeeCode})`;

  // Notice period: the contract's, or what HR enters; never a built-in default.
  let noticeDays = input.noticeDays ?? employee.noticePeriodDays ?? null;
  if (input.type === "DEATH") noticeDays = 0; // no notice applies
  const pending = noticeDays == null;
  if (pending && !self) throw new ApiError(400, "Enter the notice period days: this employee has no notice period on record");

  let noticeStart: Date | null = null;
  let absentSince: Date | null = null;
  if (input.type === "ABSCONDING") {
    absentSince = parseDateOnly(input.absentSince ?? "");
    if (!absentSince) throw new ApiError(400, "Enter the date the employee has been absent since");
    if (absentSince.getTime() > today.getTime()) throw new ApiError(400, "Absent since cannot be after today");
    if (iso(absentSince) <= iso(employee.dateOfJoining)) throw new ApiError(400, "Absent since must be after the date of joining");
    noticeStart = absentSince;
  } else if (input.noticeStart) {
    noticeStart = parseDateOnly(input.noticeStart);
    if (!noticeStart || iso(noticeStart) < iso(employee.dateOfJoining)) throw new ApiError(400, "Notice start cannot be before the date of joining");
  }
  if (input.requestedLastDay && input.requestedLastDay < iso(today)) throw new ApiError(400, "The requested last day cannot be in the past");

  let separation: Separation;
  try {
    separation = await tx.separation.create({
      data: {
        companyId, employeeId: employee.id, type: input.type, reason: input.reason, requestedOn: today,
        noticeDays: noticeDays ?? 0, noticeStart, absentSince, createdById: actor.sub,
        stepsJson: appendStep(null, {
          step: input.type === "ABSCONDING" ? "OPENED" : self ? "REQUESTED" : "INITIATED", on: iso(today), by: actor.sub, note: input.reason,
          ...(input.requestedLastDay ? { requestedLastDay: input.requestedLastDay } : {}),
          ...(pending ? { noticeDaysPending: true } : { noticeDays: noticeDays! }),
        }),
      },
    });
  } catch (error) {
    openClash(error);
  }

  if (input.type !== "ABSCONDING") {
    const approval = await startApproval(tx, {
      companyId, module: "SEPARATION", entityType: SEPARATION_ENTITY, entityId: separation.id,
      title: `${TYPE_LABELS[input.type]}: ${name}`, requesterUserId: actor.sub, subjectEmployeeId: employee.id,
      days: noticeDays ?? null,
    });
    separation = await tx.separation.update({ where: { id: separation.id }, data: { approvalRequestId: approval.id } });
  }
  await recordLifecycle(tx, { companyId, employee, before, effectiveOn: today, reason: `${TYPE_LABELS[input.type]} ${input.type === "ABSCONDING" ? "case opened" : "submitted"}`, by: actor.sub });
  await writeAudit({ companyId, userId: actor.sub, action: "SEPARATION_CREATED", entity: SEPARATION_ENTITY, entityId: separation.id,
    meta: { employeeId: employee.id, type: input.type, noticeDays, noticeDaysPending: pending, absentSince: absentSince ? iso(absentSince) : null } }, tx);
  return separation;
}

// ---------- Notice terms, absconding notices and declaration ----------

export async function updateNoticeTerms(tx: Tx, actor: Actor, id: string, input: { noticeDays?: number; noticeWaivedDays?: number; noticeStart?: string; note?: string }) {
  const separation = await lockSeparation(tx, id, actor.companyId);
  if (!OPEN_STAGES.includes(separation.stage)) throw new ApiError(409, "Notice terms can change only before the employee is relieved");
  const noticeDays = input.noticeDays ?? separation.noticeDays;
  const waived = input.noticeWaivedDays ?? separation.noticeWaivedDays;
  if (waived > noticeDays) throw new ApiError(400, "Waived days cannot exceed the notice period");
  let noticeStart = separation.noticeStart;
  if (input.noticeStart) {
    if (separation.type === "ABSCONDING") throw new ApiError(400, "An absconding case's notice runs from the absent-since date");
    noticeStart = parseDateOnly(input.noticeStart);
    if (!noticeStart || iso(noticeStart) < iso(separation.employee.dateOfJoining)) throw new ApiError(400, "Notice start cannot be before the date of joining");
  }
  const updated = await tx.separation.update({
    where: { id },
    data: {
      noticeDays, noticeWaivedDays: waived, noticeStart,
      expectedLastDay: separation.stage === "NOTICE" && noticeStart && separation.type !== "ABSCONDING" ? expectedLastDay(noticeStart, noticeDays, waived) : separation.expectedLastDay,
      stepsJson: appendStep(separation.stepsJson, { step: "NOTICE_TERMS", on: iso(await companyDay(actor.companyId, tx)), by: actor.sub, noticeDays, noticeWaivedDays: waived, ...(input.note ? { note: input.note } : {}) }),
    },
  });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SEPARATION_NOTICE_TERMS", entity: SEPARATION_ENTITY, entityId: id,
    meta: { before: { noticeDays: separation.noticeDays, noticeWaivedDays: separation.noticeWaivedDays, noticeStart: separation.noticeStart ? iso(separation.noticeStart) : null },
      after: { noticeDays, noticeWaivedDays: waived, noticeStart: noticeStart ? iso(noticeStart) : null } } }, tx);
  return updated;
}

async function assertNoPendingApproval(tx: Tx, separation: Separation) {
  if (!separation.approvalRequestId) return;
  const pending = await tx.approvalRequest.count({ where: { id: separation.approvalRequestId, status: "PENDING" } });
  if (pending) throw new ApiError(409, "A declaration is waiting for approval; wait for the decision or cancel it first");
}

export async function recordAbscondingNotice(tx: Tx, actor: Actor, id: string, input: { step: NoticeStep; on: string; ref: string }) {
  const separation = await lockSeparation(tx, id, actor.companyId);
  if (separation.type !== "ABSCONDING" || separation.stage !== "REQUESTED") throw new ApiError(409, "Notices are recorded only on an open absconding case");
  await assertNoPendingApproval(tx, separation);
  const on = parseDateOnly(input.on);
  const today = await companyDay(actor.companyId, tx);
  if (!on) throw new ApiError(400, "Date must be in YYYY-MM-DD format");
  if (on.getTime() > today.getTime()) throw new ApiError(400, "A notice cannot be dated in the future");
  if (separation.absentSince && on.getTime() < separation.absentSince.getTime()) throw new ApiError(400, "A notice cannot be dated before the absence began");
  const notices = noticesOf(separation);
  if (notices.some((n) => n.step === input.step)) throw new ApiError(409, "This notice is already recorded");
  const index = NOTICE_STEPS.indexOf(input.step);
  if (NOTICE_STEPS.slice(0, index).some((step) => !notices.some((n) => n.step === step))) throw new ApiError(400, "Record the earlier notices first");
  const last = notices[notices.length - 1];
  if (last && input.on < last.on) throw new ApiError(400, "A later notice cannot be dated before the previous one");
  const updated = await tx.separation.update({ where: { id }, data: { stepsJson: appendStep(separation.stepsJson, { step: input.step, on: input.on, by: actor.sub, ref: input.ref }) } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "ABSCONDING_NOTICE", entity: SEPARATION_ENTITY, entityId: id, meta: { step: input.step, on: input.on, ref: input.ref } }, tx);
  return updated;
}

/** HR asks for absconding to be declared: at least two notices, then an ABSCONDING approval. Never automatic. */
export async function declareAbsconding(tx: Tx, actor: Actor, id: string, input: { lastDay?: string | null; note?: string | null }) {
  const separation = await lockSeparation(tx, id, actor.companyId);
  if (separation.type !== "ABSCONDING" || separation.stage !== "REQUESTED") throw new ApiError(409, "Only an open absconding case can be declared");
  await assertNoPendingApproval(tx, separation);
  if (noticesOf(separation).length < 2) throw new ApiError(409, "Record at least two notices to the employee before declaring absconding");
  const lastDay = input.lastDay ? parseDateOnly(input.lastDay) : addCalendarDays(separation.absentSince!, -1);
  if (!lastDay) throw new ApiError(400, "Date must be in YYYY-MM-DD format");
  await lastWorkingDay(actor.companyId, separation.employee.dateOfJoining, lastDay);
  const approval = await startApproval(tx, {
    companyId: actor.companyId, module: "ABSCONDING", entityType: SEPARATION_ENTITY, entityId: id,
    title: `Absconding: ${personName(separation.employee)} (${separation.employee.employeeCode})`, requesterUserId: actor.sub, subjectEmployeeId: separation.employeeId,
  });
  const updated = await tx.separation.update({
    where: { id },
    data: { approvalRequestId: approval.id, stepsJson: appendStep(separation.stepsJson, { step: "DECLARED", on: iso(await companyDay(actor.companyId, tx)), by: actor.sub, lastDay: iso(lastDay), approvalRequestId: approval.id, ...(input.note ? { note: input.note } : {}) }) },
  });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "ABSCONDING_DECLARED", entity: SEPARATION_ENTITY, entityId: id, meta: { lastDay: iso(lastDay), approvalRequestId: approval.id } }, tx);
  return updated;
}

// ---------- Withdraw ----------

/** Close the case's pending approval as cancelled (the withdrawal is the reason). */
async function cancelPendingApproval(tx: Tx, separation: Separation, actorUserId: string, reason: string) {
  if (!separation.approvalRequestId) return;
  const request = await tx.approvalRequest.findFirst({ where: { id: separation.approvalRequestId, companyId: separation.companyId, status: "PENDING" } });
  if (!request) return;
  await tx.approvalAction.create({ data: { requestId: request.id, level: request.currentLevel, actorUserId, decision: "CANCELLED", comment: reason } });
  const claimed = await tx.approvalRequest.updateMany({ where: { id: request.id, status: "PENDING" }, data: { status: "CANCELLED", decidedAt: new Date(), dueAt: null } });
  if (claimed.count !== 1) throw new ApiError(409, "This request changed while you were withdrawing; reload and try again");
  await writeAudit({ companyId: separation.companyId, userId: actorUserId, action: "APPROVAL_CANCELLED", entity: "ApprovalRequest", entityId: request.id,
    meta: { module: request.module, entityType: request.entityType, entityId: request.entityId, reason } }, tx);
}

/**
 * Withdraw an open case: the employee their own resignation, or HR. `opts.hr`
 * says the caller already checked the HR right (separations.initiate /
 * separations.absconding over the employee); default: the ADMIN/HR role.
 */
export async function withdrawSeparation(tx: Tx, actor: Actor, id: string, reason: string, opts: { hr?: boolean } = {}) {
  const separation = await lockSeparation(tx, id, actor.companyId);
  if (!OPEN_STAGES.includes(separation.stage)) throw new ApiError(409, "Only an open separation can be withdrawn");
  const own = !!actor.employeeId && actor.employeeId === separation.employeeId;
  const hr = opts.hr ?? (actor.role === "ADMIN" || actor.role === "HR");
  if (!(hr || (own && separation.type === "RESIGNATION"))) throw new ApiError(403, "Only HR can withdraw this separation");
  if (hr && !own && actor.role !== "ADMIN" && separation.employee.user?.role === "ADMIN") throw new ApiError(403, "Only an administrator can change an administrator's separation");
  const before = await currentLifecycle(tx, separation.employee);
  const today = await companyDay(actor.companyId, tx);
  await cancelPendingApproval(tx, separation, actor.sub, reason);
  const updated = await tx.separation.update({
    where: { id },
    data: { stage: "WITHDRAWN", stepsJson: appendStep(separation.stepsJson, { step: "WITHDRAWN", on: iso(today), by: actor.sub, note: reason }) },
  });
  await recordLifecycle(tx, { companyId: actor.companyId, employee: separation.employee, before, effectiveOn: today,
    reason: separation.type === "ABSCONDING" ? `Absconding case withdrawn: ${reason}` : `Separation withdrawn: ${reason}`, by: actor.sub });
  if (!own) await notifyEmployee(tx, actor.companyId, separation.employeeId, { title: `${TYPE_LABELS[separation.type]} withdrawn`, body: reason.slice(0, 200), link: SEPARATION_LINK });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SEPARATION_WITHDRAWN", entity: SEPARATION_ENTITY, entityId: id, meta: { reason, stage: separation.stage } }, tx);
  return updated;
}

// ---------- Relieve ----------

/**
 * Relieve: the employee leaves on `actualLastDay` (validated like any exit:
 * not after today, not before joining). Runs the shared exit (EXITED,
 * dateOfLeaving, login off + sessions revoked, history, audit; refuses a
 * self-exit and the last administrator) and records the notice shortfall.
 */
export async function relieveSeparation(tx: Tx, actor: Actor, id: string, input: { actualLastDay: Date | string; noticeWaivedDays?: number; note?: string | null; fromApproval?: boolean }) {
  const separation = await lockSeparation(tx, id, actor.companyId);
  const expectedStage = input.fromApproval ? "REQUESTED" : "NOTICE";
  if (separation.stage !== expectedStage) {
    throw new ApiError(409, separation.stage === "REQUESTED" ? "This separation has not been approved yet" : "Only a separation serving notice can be relieved");
  }
  if (!input.fromApproval && separation.type === "ABSCONDING") throw new ApiError(409, "An absconding case is relieved by its approval");
  if (!input.fromApproval && actor.role !== "ADMIN" && separation.employee.user?.role === "ADMIN") throw new ApiError(403, "Only an administrator can relieve an administrator");
  const lastDay = await lastWorkingDay(actor.companyId, separation.employee.dateOfJoining, input.actualLastDay);
  const waived = input.noticeWaivedDays ?? separation.noticeWaivedDays;
  if (waived < 0 || waived > separation.noticeDays) throw new ApiError(400, "Waived days cannot exceed the notice period");
  const shortfall = noticeShortfallDays({ noticeStart: separation.noticeStart, noticeDays: separation.noticeDays, waived, actualLastDay: lastDay });
  const updated = await tx.separation.update({
    where: { id },
    data: {
      stage: "RELIEVED", actualLastDay: lastDay, noticeWaivedDays: waived,
      ...(input.fromApproval ? {} : { decidedById: separation.decidedById ?? actor.sub }),
      stepsJson: appendStep(separation.stepsJson, { step: "RELIEVED", on: iso(lastDay), by: actor.sub, lastDay: iso(lastDay), noticeWaivedDays: waived, ...(input.note ? { note: input.note } : {}) }),
    },
  });
  await exitEmployee(tx, {
    companyId: actor.companyId, actor, employeeId: separation.employeeId, lastDay,
    reason: `${TYPE_LABELS[separation.type]}: relieved`, auditMeta: { separationId: id, separationType: separation.type, noticeShortfallDays: shortfall, noticeWaivedDays: waived },
  });
  const cleanup = await applyExitCleanup(tx, { companyId: actor.companyId, employeeId: separation.employeeId, lastDay, actorUserId: actor.sub });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SEPARATION_RELIEVED", entity: SEPARATION_ENTITY, entityId: id,
    meta: { actualLastDay: iso(lastDay), expectedLastDay: separation.expectedLastDay ? iso(separation.expectedLastDay) : null, noticeShortfallDays: shortfall, noticeWaivedDays: waived } }, tx);
  return { separation: updated, noticeShortfallDays: shortfall, cleanup };
}

// ---------- Exit cleanup ----------

/**
 * Pending requests in these modules are about working here, so they end with
 * the employment when the employee raised them or is their subject. Requests
 * that outlive the exit (salary hold / release, leave encashment, Form 16,
 * asset recovery, settlement, increments...) are left alone.
 */
export const EXIT_CANCELLED_MODULES = ["SHIFT_SWAP", "TRAINING_NOMINATION", "BENEFIT_ENROLMENT", "VISITOR_PASS", "VEHICLE_PASS"] as const;

export interface ExitCleanup {
  /** Pending or approved leave starting after the last day: cancelled, balance (and comp-off credits) restored. */
  leaveCancelled: number;
  /** Leave that runs across the last day: left for HR to shorten. */
  leaveStraddling: number;
  swapsCancelled: number;
  /** Other pending requests raised by or about the employee (EXIT_CANCELLED_MODULES). */
  approvalsCancelled: number;
  /** Pending requests whose current level now has no approver: administrators were told (they may decide them). */
  approvalsStuck: number;
  rotationsEnded: number;
  rosterEnded: number;
  delegationsEnded: number;
  /** Issued assets not returned yet (recovered through the settlement). */
  assetsOutstanding: number;
}

const leaveNote = (lastDay: Date) => `Cancelled: the employee exited (last working day ${iso(lastDay)})`;

/**
 * Everything that must stop when an employee leaves, run in the exit's
 * transaction after the employee was set EXITED and their login disabled
 * (exitEmployee). Idempotent: a second run finds nothing left to change.
 *
 *  - leave starting after the last day (pending or approved) is cancelled and
 *    its days go back to the balance (approved comp-off goes back to its
 *    credits); attendance rows the approval wrote for those days, untouched
 *    by punches or regularization, are removed. Leave across the last day is
 *    only counted for HR;
 *  - pending shift swaps with or by the employee are cancelled, through their
 *    approval when one is open;
 *  - other pending requests raised by or about them in EXIT_CANCELLED_MODULES
 *    are cancelled through the approval engine (handlers close the records);
 *  - shift rotations and roster rows end on the last day (later ones are
 *    removed);
 *  - approval delegations from or to them end on the last day (later ones are
 *    removed);
 *  - pending requests where they were the only approver left at the current
 *    level are reported to the company's administrators, who may decide them
 *    (approverCapacity: stuck level);
 *  - assets still issued to them are counted (recovered in the settlement).
 */
export async function applyExitCleanup(tx: Tx, input: { companyId: string; employeeId: string; lastDay: Date; actorUserId: string }): Promise<ExitCleanup> {
  const { companyId, employeeId, lastDay, actorUserId } = input;
  const employee = await tx.employee.findFirst({ where: { id: employeeId, companyId }, select: { id: true, userId: true, firstName: true, lastName: true, employeeCode: true } });
  if (!employee) throw new ApiError(404, "Employee not found");
  const userId = employee.userId;
  const out: ExitCleanup = { leaveCancelled: 0, leaveStraddling: 0, swapsCancelled: 0, approvalsCancelled: 0, approvalsStuck: 0, rotationsEnded: 0, rosterEnded: 0, delegationsEnded: 0, assetsOutstanding: 0 };
  const reason = `${personName(employee)} (${employee.employeeCode}) exited; last working day ${iso(lastDay)}`;

  // Leave.
  const leave = await tx.leaveRequest.findMany({
    where: { employeeId, status: { in: ["PENDING", "APPROVED"] }, endDate: { gt: lastDay } },
    include: { leaveType: { select: { isCarryForward: true } } },
  });
  for (const request of leave) {
    if (request.startDate.getTime() <= lastDay.getTime()) { out.leaveStraddling++; continue; }
    const claimed = await tx.leaveRequest.updateMany({ where: { id: request.id, status: request.status }, data: { status: "CANCELLED", reviewedAt: new Date(), reviewNote: leaveNote(lastDay) } });
    if (claimed.count !== 1) continue;
    const year = request.startDate.getUTCFullYear();
    const balance = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: request.leaveTypeId, year } } });
    if (balance) {
      await tx.leaveBalance.update({ where: { id: balance.id }, data: request.status === "APPROVED" ? { used: { decrement: request.days } } : { pending: { decrement: request.days } } });
    }
    if (request.status === "APPROVED") {
      await releaseCompOffCredits(tx, employeeId, request.leaveTypeId, Number(request.days), year, request.leaveType.isCarryForward);
      await tx.attendanceRecord.deleteMany({ where: {
        companyId, employeeId, date: { gte: request.startDate, lte: request.endDate },
        status: { in: ["ON_LEAVE", "HALF_DAY"] }, checkInAt: null, checkOutAt: null, workedMinutes: 0, isRegularized: false,
      } });
    }
    if (balance) await recomputeCarryForward(tx, employeeId, request.leaveTypeId, year);
    await writeAudit({ companyId, userId: actorUserId, action: "LEAVE_CANCELLED_ON_EXIT", entity: "LeaveRequest", entityId: request.id,
      meta: { employeeId, previousStatus: request.status, days: Number(request.days), startDate: iso(request.startDate), lastDay: iso(lastDay) } }, tx);
    out.leaveCancelled++;
  }

  // Shift swaps.
  const swaps = await tx.shiftSwapRequest.findMany({ where: { companyId, status: "PENDING", OR: [{ requesterId: employeeId }, { targetId: employeeId }] }, select: { id: true, requesterId: true, targetId: true, approvalRequestId: true, date: true } });
  for (const swap of swaps) {
    let viaApproval = false;
    if (swap.approvalRequestId) viaApproval = !!(await systemCancelApproval(tx, { requestId: swap.approvalRequestId, companyId, actorUserId, reason }));
    const claimed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, status: "PENDING" }, data: { status: "CANCELLED", decidedAt: new Date() } });
    if (!viaApproval && claimed.count !== 1) continue;
    if (!viaApproval) {
      const other = swap.requesterId === employeeId ? swap.targetId : swap.requesterId;
      await notifyEmployee(tx, companyId, other, { type: "ATTENDANCE", title: "Shift swap cancelled", body: `${personName(employee)} has left; the swap for ${swap.date ? iso(swap.date) : "that date"} is cancelled`, link: "/shifts?tab=swaps" });
    }
    await writeAudit({ companyId, userId: actorUserId, action: "SHIFT_SWAP_CANCELLED_ON_EXIT", entity: "ShiftSwapRequest", entityId: swap.id, meta: { employeeId } }, tx);
    out.swapsCancelled++;
  }

  // Other employment-bound requests raised by or about the employee.
  const pending = await tx.approvalRequest.findMany({
    where: { companyId, status: "PENDING", module: { in: [...EXIT_CANCELLED_MODULES] }, OR: [{ subjectEmployeeId: employeeId }, ...(userId ? [{ requesterUserId: userId }] : [])] },
    select: { id: true }, orderBy: { createdAt: "asc" },
  });
  for (const request of pending) {
    if (await systemCancelApproval(tx, { requestId: request.id, companyId, actorUserId, reason })) out.approvalsCancelled++;
  }

  // Requests now left without an approver at their current level.
  if (userId) {
    // Requests naming the employee in any step (a plain JSON_CONTAINS on the
    // column; no JSON_TABLE in a correlated subquery, whose results MySQL 8.4
    // did not return reliably). Whether that step is the current level is
    // checked below on the parsed steps.
    const waiting = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM ApprovalRequest r
      WHERE r.companyId = ${companyId} AND r.status = 'PENDING'
        AND JSON_CONTAINS(r.stepsJson, JSON_OBJECT('userIds', JSON_ARRAY(${userId})))
      LIMIT 500`;
    const rows = waiting.length ? await tx.approvalRequest.findMany({ where: { id: { in: waiting.map((w) => w.id) } }, include: { actions: { where: { decision: "APPROVED" }, select: { level: true, actorUserId: true, onBehalfOf: true } } } }) : [];
    for (const request of rows) {
      const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
      if (!step || !step.userIds.includes(userId)) continue;
      const prior = new Set(request.actions.filter((a) => a.level < request.currentLevel).flatMap((a) => [a.actorUserId, a.onBehalfOf].filter((id): id is string => !!id)));
      if (!(await remainingApprovers(tx, companyId, step, prior)).length) out.approvalsStuck++;
    }
    if (out.approvalsStuck) {
      const admins = await tx.user.findMany({ where: { companyId, isActive: true, role: "ADMIN", id: { not: actorUserId } }, select: { id: true } });
      await notifyUsers(tx, admins.map((a) => a.id), {
        type: "APPROVAL",
        title: `${out.approvalsStuck} pending approval${out.approvalsStuck === 1 ? "" : "s"} lost their approver`,
        body: `${personName(employee)} has left. As an administrator you can decide them from Approvals.`,
        link: "/approvals",
      });
    }
  }

  // Rotations and roster.
  out.rotationsEnded += (await tx.rotationAssignment.deleteMany({ where: { employeeId, startDate: { gt: lastDay } } })).count;
  out.rotationsEnded += (await tx.rotationAssignment.updateMany({ where: { employeeId, startDate: { lte: lastDay }, OR: [{ endDate: null }, { endDate: { gt: lastDay } }] }, data: { endDate: lastDay } })).count;
  out.rosterEnded += (await tx.shiftAssignment.deleteMany({ where: { employeeId, startDate: { gt: lastDay } } })).count;
  out.rosterEnded += (await tx.shiftAssignment.updateMany({ where: { employeeId, startDate: { lte: lastDay }, OR: [{ endDate: null }, { endDate: { gt: lastDay } }] }, data: { endDate: lastDay } })).count;

  // Delegations.
  if (userId) {
    const involved = { companyId, OR: [{ fromUserId: userId }, { toUserId: userId }] };
    out.delegationsEnded += (await tx.approvalDelegation.deleteMany({ where: { ...involved, startsOn: { gt: lastDay } } })).count;
    out.delegationsEnded += (await tx.approvalDelegation.updateMany({ where: { ...involved, endsOn: { gt: lastDay } }, data: { endsOn: lastDay } })).count;
  }

  out.assetsOutstanding = await tx.assetAssignment.count({ where: { employeeId, returnedAt: null, asset: { companyId } } });
  await writeAudit({ companyId, userId: actorUserId, action: "EMPLOYEE_EXIT_CLEANUP", entity: "Employee", entityId: employeeId, meta: { lastDay: iso(lastDay), ...out } }, tx);
  return out;
}

// ---------- Settlement close ----------

/** The full and final settlement was paid or recovered: close the employee's relieved separation. */
export async function closeSeparationForSettlement(tx: Tx, input: { companyId: string; employeeId: string; exitCaseId: string; actorUserId: string; on: string }) {
  const rows = await tx.separation.findMany({ where: { companyId: input.companyId, employeeId: input.employeeId, stage: "RELIEVED" }, orderBy: [{ actualLastDay: "desc" }, { createdAt: "desc" }], take: 1 });
  const separation = rows[0];
  if (!separation) return null;
  const updated = await tx.separation.update({
    where: { id: separation.id },
    data: { stage: "CLOSED", stepsJson: appendStep(separation.stepsJson, { step: "CLOSED", on: input.on, by: input.actorUserId, exitCaseId: input.exitCaseId }) },
  });
  await writeAudit({ companyId: input.companyId, userId: input.actorUserId, action: "SEPARATION_CLOSED", entity: SEPARATION_ENTITY, entityId: separation.id, meta: { exitCaseId: input.exitCaseId } }, tx);
  return updated;
}

/** Last day, notice and waiver of the employee's relieved separation, for the settlement form. */
export async function settlementPrefill(client: Pick<Tx, "separation">, companyId: string, employeeId: string) {
  const rows = await client.separation.findMany({ where: { companyId, employeeId, stage: { in: ["RELIEVED", "CLOSED"] } }, orderBy: [{ actualLastDay: "desc" }, { createdAt: "desc" }], take: 1 });
  const s = rows[0];
  if (!s) return null;
  return {
    separationId: s.id, type: s.type, typeLabel: TYPE_LABELS[s.type], stage: s.stage,
    lastDay: s.actualLastDay ? iso(s.actualLastDay) : null, expectedLastDay: s.expectedLastDay ? iso(s.expectedLastDay) : null,
    noticeDays: s.noticeDays, noticeWaivedDays: s.noticeWaivedDays, noticeShortfallDays: shortfallOf(s),
  };
}

// ---------- Approval handlers ----------

async function loadForApproval(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== SEPARATION_ENTITY) throw new ApiError(400, "This approval is not a separation");
  return lockSeparation(tx, request.entityId, request.companyId);
}

/** Who made the final decision, and their comment. */
async function finalAction(tx: Tx, request: ApprovalRequest) {
  return tx.approvalAction.findFirst({ where: { requestId: request.id }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
}

async function closeAsWithdrawn(tx: Tx, request: ApprovalRequest, step: "REJECTED" | "CANCELLED") {
  const separation = await loadForApproval(tx, request);
  // A withdrawal from Separations already closed the case before cancelling its approval.
  if (!OPEN_STAGES.includes(separation.stage)) return;
  const action = await finalAction(tx, request);
  const today = await companyDay(request.companyId, tx);
  const before = await currentLifecycle(tx, separation.employee);
  await tx.separation.update({
    where: { id: separation.id },
    data: { stage: "WITHDRAWN", decidedById: action?.actorUserId ?? null,
      stepsJson: appendStep(separation.stepsJson, { step, on: iso(today), by: action?.actorUserId ?? null, approvalRequestId: request.id, ...(action?.comment ? { note: action.comment } : {}) }) },
  });
  await recordLifecycle(tx, { companyId: request.companyId, employee: separation.employee, before, effectiveOn: today,
    reason: `${TYPE_LABELS[separation.type]} ${step === "REJECTED" ? "rejected" : "cancelled"}${action?.comment ? `: ${action.comment}` : ""}`, by: action?.actorUserId ?? null });
  await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: `SEPARATION_${step}`, entity: SEPARATION_ENTITY, entityId: separation.id, meta: { approvalRequestId: request.id, note: action?.comment ?? null } }, tx);
}

export const separationHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const separation = await loadForApproval(tx, request);
    if (separation.stage !== "REQUESTED" || separation.type === "ABSCONDING") throw new ApiError(409, "This separation is no longer waiting for approval");
    if (noticeDaysPending(separation)) throw new ApiError(409, "Enter the notice period days on this separation (Separations page) before approving it");
    const action = await finalAction(tx, request);
    const before = await currentLifecycle(tx, separation.employee);
    const noticeStart = separation.noticeStart ?? separation.requestedOn;
    const lastDay = expectedLastDay(noticeStart, separation.noticeDays, separation.noticeWaivedDays);
    await tx.separation.update({
      where: { id: separation.id },
      data: { stage: "NOTICE", noticeStart, expectedLastDay: lastDay, decidedById: action?.actorUserId ?? null,
        stepsJson: appendStep(separation.stepsJson, { step: "APPROVED", on: iso(await companyDay(request.companyId, tx)), by: action?.actorUserId ?? null, approvalRequestId: request.id, lastDay: iso(lastDay), ...(action?.comment ? { note: action.comment } : {}) }) },
    });
    await recordLifecycle(tx, { companyId: request.companyId, employee: separation.employee, before, effectiveOn: noticeStart, reason: `${TYPE_LABELS[separation.type]} approved; notice started`, by: action?.actorUserId ?? null });
    await notifyEmployee(tx, request.companyId, separation.employeeId, {
      title: `${TYPE_LABELS[separation.type]} approved: notice period started`, body: `Expected last working day ${iso(lastDay)}`, link: SEPARATION_LINK,
    });
    await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: "SEPARATION_APPROVED", entity: SEPARATION_ENTITY, entityId: separation.id,
      meta: { approvalRequestId: request.id, noticeStart: iso(noticeStart), expectedLastDay: iso(lastDay), noticeDays: separation.noticeDays } }, tx);
  },
  onRejected: (tx, request) => closeAsWithdrawn(tx, request, "REJECTED"),
  onCancelled: (tx, request) => closeAsWithdrawn(tx, request, "CANCELLED"),
  describe: (request) => request.title,
};

async function keepAbscondingOpen(tx: Tx, request: ApprovalRequest, step: "DECLARATION_REJECTED" | "DECLARATION_CANCELLED") {
  const separation = await loadForApproval(tx, request);
  if (separation.stage !== "REQUESTED") return;
  const action = await finalAction(tx, request);
  await tx.separation.update({
    where: { id: separation.id },
    data: { stepsJson: appendStep(separation.stepsJson, { step, on: iso(await companyDay(request.companyId, tx)), by: action?.actorUserId ?? null, approvalRequestId: request.id, ...(action?.comment ? { note: action.comment } : {}) }) },
  });
  await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: `ABSCONDING_${step}`, entity: SEPARATION_ENTITY, entityId: separation.id, meta: { approvalRequestId: request.id } }, tx);
}

export const abscondingHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const separation = await loadForApproval(tx, request);
    if (separation.type !== "ABSCONDING" || separation.stage !== "REQUESTED") throw new ApiError(409, "This absconding case is no longer waiting for approval");
    const declared = [...readTimeline(separation.stepsJson)].reverse().find((s) => s.step === "DECLARED" && s.approvalRequestId === request.id);
    const lastDay = declared?.lastDay ?? iso(addCalendarDays(separation.absentSince!, -1));
    const action = await finalAction(tx, request);
    if (!action) throw new ApiError(409, "This approval has no decision recorded");
    await tx.separation.update({
      where: { id: separation.id },
      data: { decidedById: action.actorUserId, stepsJson: appendStep(separation.stepsJson, { step: "APPROVED", on: iso(await companyDay(request.companyId, tx)), by: action.actorUserId, approvalRequestId: request.id, ...(action.comment ? { note: action.comment } : {}) }) },
    });
    const approver = await tx.user.findFirst({ where: { id: action.actorUserId, companyId: request.companyId }, select: { id: true, role: true, employee: { select: { id: true } } } });
    await relieveSeparation(tx, { sub: action.actorUserId, role: approver?.role ?? "HR", companyId: request.companyId, employeeId: approver?.employee?.id ?? null },
      separation.id, { actualLastDay: lastDay, fromApproval: true, note: "Absconding declared" });
    // The requester hears from the engine's own decision notice; the absent worker's login is now disabled.
  },
  onRejected: (tx, request) => keepAbscondingOpen(tx, request, "DECLARATION_REJECTED"),
  onCancelled: (tx, request) => keepAbscondingOpen(tx, request, "DECLARATION_CANCELLED"),
  describe: (request) => request.title,
};

registerApprovalHandler("SEPARATION", separationHandler);
registerApprovalHandler("ABSCONDING", abscondingHandler);
