import type { ApprovalRequest, IncrementKind, Prisma, SalaryIncrement } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler } from "../approval-handlers";
import { startApproval } from "../approvals";
import { writeAudit } from "../audit";
import { notifyEmployee, personName } from "../notify";
import { companyDay } from "../lifecycle";
import { assertPayrollOpen } from "../statutory-rules";
import { STRUCTURE_ASSIGNMENT_REF, basicAsOf, isMonthStart, isoDay, lockEmployeeForPay, round2, structureChangeWaitsFor, syncCurrentSalary, usableStructure, writeBasicRevision } from "../salary";

/**
 * Increments, promotions, corrections and restructures.
 *
 *   propose (payroll.increments.propose; managers for their team) -> PENDING
 *     + INCREMENT approval (amount = annual change in basic)
 *   approved, effective on or before today -> APPLIED: SalaryRevision at the
 *     effective date, EmployeeSalary / baseSalary / structure / designation
 *     updated now
 *   approved, effective later -> APPROVED: the SalaryRevision is written now
 *     (payroll reads basic from it), the structure and designation follow on
 *     the effective date through applyDueIncrements (-> APPLIED)
 *   rejected / cancelled -> REJECTED / CANCELLED
 *
 * Effective dates are the first of a month (payroll applies a revision for
 * the whole month) and may never fall inside a processed payroll month; that
 * is checked when proposing and again when applying.
 */

type Tx = Prisma.TransactionClient;
type Actor = { sub: string; companyId: string; employeeId?: string | null };

export const INCREMENT_ENTITY = "SalaryIncrement";
export const INCREMENT_LINK = "/payroll/increments";
export const INCREMENT_KINDS = ["INCREMENT", "PROMOTION", "CORRECTION", "RESTRUCTURE"] as const satisfies readonly IncrementKind[];
export const KIND_LABELS: Record<IncrementKind, string> = { INCREMENT: "Increment", PROMOTION: "Promotion", CORRECTION: "Salary correction", RESTRUCTURE: "Salary restructure" };

const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value.toString()));

export interface ProposeInput {
  employeeId: string;
  kind: IncrementKind;
  effectiveFrom: Date;
  newBasic?: number | null;
  percent?: number | null;
  newStructureId?: string | null;
  newDesignationId?: string | null;
  reason: string;
  sourceRef?: string | null;
}

/** New basic and percent from one of them (the other is derived). */
export function resolveAmounts(oldBasic: number, input: { newBasic?: number | null; percent?: number | null }): { newBasic: number; percent: number | null } {
  if (input.newBasic != null && input.percent != null) throw new ApiError(400, "Give either the new basic or the percent, not both");
  if (input.newBasic != null) {
    const newBasic = round2(input.newBasic);
    return { newBasic, percent: oldBasic > 0 ? round2(((newBasic - oldBasic) / oldBasic) * 100) : null };
  }
  if (input.percent != null) {
    if (!(oldBasic > 0)) throw new ApiError(409, "This employee has no basic salary yet; enter the new basic instead of a percent");
    return { newBasic: round2(oldBasic * (1 + input.percent / 100)), percent: round2(input.percent) };
  }
  throw new ApiError(400, "Enter the new basic or the increase percent");
}

/** Why the proposal makes no sense for its kind, or null. */
export function kindProblem(kind: IncrementKind, oldBasic: number, newBasic: number, changes: { structure: boolean; designation: boolean }): string | null {
  if (!(newBasic > 0)) return "The new basic must be more than zero";
  if (kind === "INCREMENT" && !(newBasic > oldBasic)) return "An increment must raise the basic; use a salary correction for a reduction";
  if (kind === "PROMOTION" && newBasic < oldBasic) return "A promotion cannot reduce the basic; use a salary correction for that";
  if (kind === "PROMOTION" && !changes.designation && newBasic === oldBasic) return "A promotion needs a new designation or a higher basic";
  if (kind === "RESTRUCTURE" && !changes.structure) return "Choose the new salary structure for a restructure";
  if (newBasic === oldBasic && !changes.structure && !changes.designation) return "Nothing would change: the basic, structure and designation are the same";
  return null;
}

function openClash(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This employee already has an increment pending or approved from that date");
  throw error;
}

/** Create a proposal and its approval. The caller has checked the employee is within the actor's scope. */
export async function proposeIncrement(tx: Tx, actor: Actor, input: ProposeInput): Promise<SalaryIncrement> {
  const employee = await lockEmployeeForPay(tx, actor.companyId, input.employeeId);
  if (actor.employeeId && actor.employeeId === employee.id) throw new ApiError(403, "You cannot propose a change to your own salary");
  if (employee.status === "EXITED" || employee.dateOfLeaving) throw new ApiError(409, "This employee has left or is leaving; their salary can no longer be revised");
  const { effectiveFrom } = input;
  if (!isMonthStart(effectiveFrom)) throw new ApiError(400, "Payroll applies a revision for whole months: the effective date must be the first day of a month");
  if (effectiveFrom < employee.dateOfJoining) throw new ApiError(400, `The effective date cannot be before the joining date (${isoDay(employee.dateOfJoining)})`);
  const today = await companyDay(actor.companyId, tx);
  if (effectiveFrom.getTime() - today.getTime() > 366 * 86400000) throw new ApiError(400, "The effective date can be at most a year ahead");
  await assertPayrollOpen(tx, actor.companyId, effectiveFrom, null, "This salary revision");

  const structure = input.newStructureId ? await usableStructure(tx, actor.companyId, input.newStructureId) : null;
  const designation = input.newDesignationId ? await tx.designation.findFirst({ where: { id: input.newDesignationId, companyId: actor.companyId }, select: { id: true, title: true } }) : null;
  if (input.newDesignationId && !designation) throw new ApiError(404, "Designation not found");

  const oldBasic = await basicAsOf(tx, employee, effectiveFrom);
  const { newBasic, percent } = resolveAmounts(oldBasic, input);
  const changes = {
    structure: !!structure && structure.id !== employee.salary?.structureId,
    designation: !!designation && designation.id !== employee.designationId,
  };
  if (structure && !changes.structure) throw new ApiError(409, `The employee is already on ${structure.name}`);
  if (designation && !changes.designation) throw new ApiError(409, `The employee is already ${designation.title}`);
  const problem = kindProblem(input.kind, oldBasic, newBasic, changes);
  if (problem) throw new ApiError(400, problem);
  if (percent != null && Math.abs(percent) >= 100000) throw new ApiError(400, "That percent is out of range");

  const open = await tx.salaryIncrement.findFirst({ where: { employeeId: employee.id, effectiveFrom, status: { in: ["PENDING", "APPROVED"] } }, select: { id: true } });
  if (open) throw new ApiError(409, "This employee already has an increment pending or approved from that date");
  const increment = await tx.salaryIncrement.create({
    data: {
      companyId: actor.companyId, employeeId: employee.id, kind: input.kind, effectiveFrom, oldBasic, newBasic, percent,
      oldStructureId: employee.salary?.structureId ?? null, newStructureId: structure?.id ?? null, newDesignationId: designation?.id ?? null,
      reason: input.reason, sourceRef: input.sourceRef ?? null, requestedById: actor.sub,
    },
  }).catch(openClash);

  const approval = await startApproval(tx, {
    companyId: actor.companyId, module: "INCREMENT", entityType: INCREMENT_ENTITY, entityId: increment.id,
    // No amounts in the title: it reaches approvers' notifications.
    title: `${KIND_LABELS[input.kind]}: ${personName(employee)} (${employee.employeeCode}) from ${isoDay(effectiveFrom)}`,
    requesterUserId: actor.sub, subjectEmployeeId: employee.id,
    amount: round2(Math.abs(newBasic - oldBasic) * 12),
  });
  const updated = await tx.salaryIncrement.update({ where: { id: increment.id }, data: { approvalRequestId: approval.id } });
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: "INCREMENT_PROPOSED", entity: INCREMENT_ENTITY, entityId: increment.id,
    meta: { employeeId: employee.id, kind: input.kind, effectiveFrom: isoDay(effectiveFrom), oldBasic, newBasic, percent,
      newStructureId: structure?.id ?? null, newDesignationId: designation?.id ?? null, sourceRef: input.sourceRef ?? null, approvalRequestId: approval.id },
  }, tx);
  return updated;
}

/** Structure, designation and today's basic for an approved increment whose date has come. */
async function applyCurrent(tx: Tx, increment: SalaryIncrement, today: Date, actorUserId: string | null) {
  const employee = await lockEmployeeForPay(tx, increment.companyId, increment.employeeId);
  await syncCurrentSalary(tx, { employee, today, structureId: increment.newStructureId, structureFrom: increment.effectiveFrom, designationId: increment.newDesignationId });
  const claimed = await tx.salaryIncrement.updateMany({ where: { id: increment.id, status: { in: ["PENDING", "APPROVED"] } }, data: { status: "APPLIED", appliedAt: new Date() } });
  if (claimed.count !== 1) throw new ApiError(409, "This increment changed while it was being applied; reload and try again");
  await writeAudit({
    companyId: increment.companyId, userId: actorUserId ?? undefined, action: "INCREMENT_APPLIED", entity: INCREMENT_ENTITY, entityId: increment.id,
    meta: { employeeId: increment.employeeId, effectiveFrom: isoDay(increment.effectiveFrom), newStructureId: increment.newStructureId, newDesignationId: increment.newDesignationId },
  }, tx);
}

/**
 * A structure change moves EmployeeSalary.effectiveFrom, and payroll cannot
 * rebuild an older structure, so moving it before the previous month's payroll
 * is calculated would block that month. Wait (stay APPROVED) while the month
 * before the effective date has no calculated run and still has to be paid on
 * the old structure (structureChangeWaitsFor in salary.ts: payroll history, or
 * the employee's attendance in that month); the basic itself is already in
 * SalaryRevision. Structure assignments that had to wait use the same path.
 */
async function structureMayMove(tx: Tx, increment: SalaryIncrement): Promise<boolean> {
  if (!increment.newStructureId) return true;
  const employee = await tx.employee.findUnique({ where: { id: increment.employeeId }, select: { dateOfJoining: true } });
  if (!employee) return true;
  return !(await structureChangeWaitsFor(tx, { companyId: increment.companyId, employeeId: increment.employeeId, effectiveFrom: increment.effectiveFrom, dateOfJoining: employee.dateOfJoining }));
}

async function actorOf(tx: Tx, request: ApprovalRequest, decision: "APPROVED" | "REJECTED" | "CANCELLED") {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision }, orderBy: { createdAt: "desc" }, select: { actorUserId: true } });
  return action?.actorUserId ?? null;
}

async function incrementOf(tx: Tx, request: ApprovalRequest) {
  const increment = await tx.salaryIncrement.findFirst({ where: { id: request.entityId, companyId: request.companyId } });
  return increment && increment.approvalRequestId === request.id && increment.status === "PENDING" ? increment : null;
}

export async function applyIncrementOutcome(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED") {
  const increment = await incrementOf(tx, request);
  if (!increment) {
    if (outcome === "APPROVED") throw new ApiError(409, "This increment is no longer waiting for this approval");
    return;
  }
  const actorUserId = await actorOf(tx, request, outcome);
  if (outcome !== "APPROVED") {
    await tx.salaryIncrement.update({ where: { id: increment.id }, data: { status: outcome } });
    await writeAudit({ companyId: increment.companyId, userId: actorUserId ?? undefined, action: `INCREMENT_${outcome}`, entity: INCREMENT_ENTITY, entityId: increment.id, meta: { approvalRequestId: request.id } }, tx);
    return;
  }
  // Payroll may have been processed while the request waited.
  await assertPayrollOpen(tx, increment.companyId, increment.effectiveFrom, null, "Applying this salary revision");
  if (increment.newStructureId) await usableStructure(tx, increment.companyId, increment.newStructureId);
  const employee = await lockEmployeeForPay(tx, increment.companyId, increment.employeeId);
  if (employee.status === "EXITED") throw new ApiError(409, "This employee has left; reject this increment instead");
  await writeBasicRevision(tx, { employee, effectiveFrom: increment.effectiveFrom, basic: num(increment.newBasic)!, actorUserId: actorUserId ?? increment.requestedById });

  const today = await companyDay(increment.companyId, tx);
  const due = increment.effectiveFrom <= today && await structureMayMove(tx, increment);
  if (due) {
    await applyCurrent(tx, increment, today, actorUserId);
  } else {
    await tx.salaryIncrement.update({ where: { id: increment.id }, data: { status: "APPROVED" } });
    await writeAudit({ companyId: increment.companyId, userId: actorUserId ?? undefined, action: "INCREMENT_APPROVED", entity: INCREMENT_ENTITY, entityId: increment.id,
      meta: { approvalRequestId: request.id, effectiveFrom: isoDay(increment.effectiveFrom) } }, tx);
  }
  await notifyEmployee(tx, increment.companyId, increment.employeeId, {
    type: "PAYROLL",
    title: `Your ${KIND_LABELS[increment.kind].toLowerCase()} has been approved`,
    body: `Effective from ${isoDay(increment.effectiveFrom)}`,
    link: "/payroll",
  });
}

/**
 * Finish approved increments whose effective date has arrived (structure,
 * designation, current basic). Idempotent; call before payroll reads
 * EmployeeSalary for a month and whenever increments are listed.
 */
export async function applyDueIncrements(tx: Tx, companyId: string, today?: Date, options: { force?: boolean } = {}): Promise<number> {
  const day = today ?? (await companyDay(companyId, tx));
  const due = await tx.salaryIncrement.findMany({ where: { companyId, status: "APPROVED", effectiveFrom: { lte: day } }, orderBy: { effectiveFrom: "asc" }, take: 500 });
  let applied = 0;
  for (const increment of due) {
    // The payroll run of the effective month forces: the months before it are done.
    if (!options.force && !(await structureMayMove(tx, increment))) continue;
    await applyCurrent(tx, increment, day, null);
    applied++;
  }
  return applied;
}

/**
 * Withdraw an approved increment that has not taken effect yet: its revision
 * is removed (when it still holds this increment's basic) and it becomes
 * CANCELLED. Pending ones are cancelled through their approval instead.
 */
export async function withdrawApprovedIncrement(tx: Tx, actor: Actor, incrementId: string, reason: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM SalaryIncrement WHERE id = ${incrementId} AND companyId = ${actor.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Increment not found");
  const increment = await tx.salaryIncrement.findUniqueOrThrow({ where: { id: incrementId } });
  if (increment.status !== "APPROVED") throw new ApiError(409, "Only an approved increment that has not taken effect can be withdrawn here");
  const today = await companyDay(actor.companyId, tx);
  // A structure assignment waiting for the previous month's payroll has not taken effect yet, whatever its date.
  const scheduledAssignment = increment.sourceRef === STRUCTURE_ASSIGNMENT_REF;
  if (increment.effectiveFrom <= today && !scheduledAssignment) throw new ApiError(409, "This increment has already taken effect; propose a salary correction instead");
  await assertPayrollOpen(tx, actor.companyId, increment.effectiveFrom, null, "Withdrawing this salary revision");
  // Remove the revision only when this change wrote it (an assignment may keep the basic).
  if (!(scheduledAssignment && increment.oldBasic.equals(increment.newBasic))) {
    await tx.salaryRevision.deleteMany({ where: { employeeId: increment.employeeId, effectiveFrom: increment.effectiveFrom, basicAmount: increment.newBasic } });
    // A scheduled assignment already moved today's basic: put it back to the revision still in effect.
    if (scheduledAssignment) await syncCurrentSalary(tx, { employee: await lockEmployeeForPay(tx, actor.companyId, increment.employeeId), today });
  }
  const updated = await tx.salaryIncrement.update({ where: { id: increment.id }, data: { status: "CANCELLED" } });
  await notifyEmployee(tx, actor.companyId, increment.employeeId, { type: "PAYROLL", title: `Your ${KIND_LABELS[increment.kind].toLowerCase()} from ${isoDay(increment.effectiveFrom)} was withdrawn`, link: "/payroll" });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "INCREMENT_WITHDRAWN", entity: INCREMENT_ENTITY, entityId: increment.id, meta: { reason, effectiveFrom: isoDay(increment.effectiveFrom) } }, tx);
  return updated;
}

registerApprovalHandler("INCREMENT", {
  onApproved: (tx, request) => applyIncrementOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyIncrementOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyIncrementOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving revises the salary from that date.`,
});
