import type { ApprovalRequest, Prisma, SalaryHold, SalaryHoldStatus } from "@prisma/client";
import { ApiError } from "./errors";
import { lockKey } from "./db-lock";
import { startApproval } from "./approvals";
import { writeAudit } from "./audit";
import { notifyEmployee, personName } from "./notify";
import { companyDay } from "./lifecycle";

/**
 * Salary hold and release, one employee and month at a time.
 *
 *   request hold (payroll.hold) -> PENDING + SALARY_HOLD approval
 *     approved -> HELD; rejected -> REJECTED; cancelled -> CANCELLED
 *   HELD -> request release (reason) -> RELEASE_PENDING + SALARY_RELEASE approval
 *     approved -> RELEASED (releasedBy / releasedAt); rejected or cancelled -> HELD
 *   RELEASED -> HR may record paymentRef / paidOn when the held salary is paid
 *     outside the month's bank batch.
 *
 * A PENDING, HELD or RELEASE_PENDING hold keeps the payslip out of the bank
 * payment (heldPayslipIds). Payroll links holds to the month's payslips
 * (attachHoldsToRun); a hold requested after payroll is processed links
 * itself to the existing payslip. A month already paid cannot be held.
 */

type Tx = Prisma.TransactionClient;
type LockTx = Parameters<typeof lockKey>[0];
type Actor = { sub: string; companyId: string; role?: string; employeeId?: string | null };

export const HOLD_ENTITY = "SalaryHold";
export const HOLD_LINK = "/payroll/holds";
/** Holds that withhold payment. */
export const LIVE_HOLD_STATUSES = ["PENDING", "HELD", "RELEASE_PENDING"] as const satisfies readonly SalaryHoldStatus[];
export const HOLD_STATUS_LABELS: Record<SalaryHoldStatus, string> = {
  PENDING: "Hold awaiting approval", HELD: "Held", RELEASE_PENDING: "Release awaiting approval", RELEASED: "Released", REJECTED: "Hold rejected", CANCELLED: "Cancelled",
};

const monthOf = (date: Date) => date.toISOString().slice(0, 7);

function nextMonth(month: string) {
  const [y, m] = month.split("-").map(Number);
  return monthOf(new Date(Date.UTC(y, m, 1)));
}

async function lockHold(tx: Tx, companyId: string, holdId: string): Promise<SalaryHold> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM SalaryHold WHERE id = ${holdId} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Salary hold not found");
  return tx.salaryHold.findUniqueOrThrow({ where: { id: holdId } });
}

/**
 * Serialise hold changes of one company and month with payroll payment.
 * Recording a run's payment takes the same lock before reading
 * heldPayslipIds, so a hold requested at the same moment either lands before
 * (and is held out of the bank batch) or sees the month as paid.
 */
export function lockMonth(tx: LockTx, companyId: string, month: string) {
  return lockKey(tx, `salary-hold:${companyId}:${month}`);
}

async function paidRun(tx: Tx, companyId: string, month: string) {
  const run = await tx.payrollRun.findUnique({ where: { companyId_month: { companyId, month } }, select: { id: true, paidAt: true, paymentReference: true } });
  return { run, paid: !!(run?.paidAt || run?.paymentReference) };
}

function liveClash(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This employee's salary for that month is already held or waiting for a hold decision");
  throw error;
}

/** Request a hold. The caller has checked the employee is within the actor's scope. */
export async function requestHold(tx: Tx, actor: Actor, input: { employeeId: string; month: string; reason: string }): Promise<SalaryHold> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM Employee WHERE id = ${input.employeeId} AND companyId = ${actor.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Employee not found");
  const employee = await tx.employee.findUniqueOrThrow({ where: { id: input.employeeId }, select: { id: true, employeeCode: true, firstName: true, lastName: true, dateOfJoining: true, dateOfLeaving: true } });
  if (actor.employeeId && actor.employeeId === employee.id) throw new ApiError(403, "You cannot hold your own salary");
  const { month } = input;
  if (month < monthOf(employee.dateOfJoining)) throw new ApiError(400, `The employee joined in ${monthOf(employee.dateOfJoining)}; choose that month or later`);
  if (employee.dateOfLeaving && month > monthOf(employee.dateOfLeaving)) throw new ApiError(400, `The employee's last month is ${monthOf(employee.dateOfLeaving)}`);
  const today = await companyDay(actor.companyId, tx);
  if (month > nextMonth(monthOf(today))) throw new ApiError(400, "A salary can be held for the current or next month at the latest");

  await lockMonth(tx, actor.companyId, month);
  const { run, paid } = await paidRun(tx, actor.companyId, month);
  if (paid) throw new ApiError(409, `Salaries for ${month} are already paid; a paid salary cannot be held`);
  const live = await tx.salaryHold.findFirst({ where: { employeeId: employee.id, month, status: { in: [...LIVE_HOLD_STATUSES] } }, select: { id: true } });
  if (live) throw new ApiError(409, "This employee's salary for that month is already held or waiting for a hold decision");
  const payslip = run ? await tx.payslip.findUnique({ where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: employee.id } }, select: { id: true } }) : null;

  const hold = await tx.salaryHold.create({
    data: { companyId: actor.companyId, employeeId: employee.id, month, reason: input.reason, requestedById: actor.sub, payslipId: payslip?.id ?? null },
  }).catch(liveClash);
  const approval = await startApproval(tx, {
    companyId: actor.companyId, module: "SALARY_HOLD", entityType: HOLD_ENTITY, entityId: hold.id,
    title: `Hold salary: ${personName(employee)} (${employee.employeeCode}) for ${month}`, requesterUserId: actor.sub, subjectEmployeeId: employee.id,
  });
  const updated = await tx.salaryHold.update({ where: { id: hold.id }, data: { holdApprovalId: approval.id } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SALARY_HOLD_REQUESTED", entity: HOLD_ENTITY, entityId: hold.id,
    meta: { employeeId: employee.id, month, reason: input.reason, payslipId: payslip?.id ?? null, approvalRequestId: approval.id } }, tx);
  return updated;
}

/** Ask to release a HELD salary. */
export async function requestRelease(tx: Tx, actor: Actor, holdId: string, reason: string): Promise<SalaryHold> {
  const hold = await lockHold(tx, actor.companyId, holdId);
  if (hold.status !== "HELD") throw new ApiError(409, hold.status === "RELEASE_PENDING" ? "A release is already waiting for approval" : "Only a held salary can be released");
  const employee = await tx.employee.findUniqueOrThrow({ where: { id: hold.employeeId }, select: { id: true, employeeCode: true, firstName: true, lastName: true } });
  if (actor.employeeId && actor.employeeId === employee.id) throw new ApiError(403, "You cannot release your own salary");
  const approval = await startApproval(tx, {
    companyId: actor.companyId, module: "SALARY_RELEASE", entityType: HOLD_ENTITY, entityId: hold.id,
    title: `Release held salary: ${personName(employee)} (${employee.employeeCode}) for ${hold.month}`, requesterUserId: actor.sub, subjectEmployeeId: employee.id,
  });
  const updated = await tx.salaryHold.update({ where: { id: hold.id }, data: { status: "RELEASE_PENDING", releaseReason: reason, releaseApprovalId: approval.id } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SALARY_RELEASE_REQUESTED", entity: HOLD_ENTITY, entityId: hold.id, meta: { reason, approvalRequestId: approval.id } }, tx);
  return updated;
}

/** Record how a released salary was paid outside the month's bank batch. */
export async function recordHoldPayment(tx: Tx, actor: Actor, holdId: string, input: { paymentRef: string; paidOn: Date }): Promise<SalaryHold> {
  const hold = await lockHold(tx, actor.companyId, holdId);
  if (hold.status !== "RELEASED") throw new ApiError(409, "Record the payment after the salary is released");
  if (hold.paidOn || hold.paymentRef) throw new ApiError(409, "The payment of this released salary is already recorded");
  const today = await companyDay(actor.companyId, tx);
  if (input.paidOn > today) throw new ApiError(400, "The payment date cannot be in the future");
  if (hold.releasedAt && input.paidOn.toISOString().slice(0, 10) < hold.releasedAt.toISOString().slice(0, 10)) throw new ApiError(400, "The payment date cannot be before the release");
  const updated = await tx.salaryHold.update({ where: { id: hold.id }, data: { paymentRef: input.paymentRef, paidOn: input.paidOn } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "SALARY_HOLD_PAID", entity: HOLD_ENTITY, entityId: hold.id, meta: { paymentRef: input.paymentRef, paidOn: input.paidOn.toISOString().slice(0, 10) } }, tx);
  return updated;
}

/** The pending approval of a hold (hold or release), for cancelling it. */
export function pendingApprovalOf(hold: Pick<SalaryHold, "status" | "holdApprovalId" | "releaseApprovalId">): string | null {
  if (hold.status === "PENDING") return hold.holdApprovalId;
  if (hold.status === "RELEASE_PENDING") return hold.releaseApprovalId;
  return null;
}

async function actorOf(tx: Tx, request: ApprovalRequest, decision: "APPROVED" | "REJECTED" | "CANCELLED") {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision }, orderBy: { createdAt: "desc" }, select: { actorUserId: true } });
  return action?.actorUserId ?? null;
}

type Outcome = "APPROVED" | "REJECTED" | "CANCELLED";

/** SALARY_HOLD finished: approved -> HELD, rejected -> REJECTED, cancelled -> CANCELLED. */
export async function applyHoldOutcome(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const hold = await tx.salaryHold.findFirst({ where: { id: request.entityId, companyId: request.companyId } });
  if (!hold || hold.holdApprovalId !== request.id || hold.status !== "PENDING") {
    if (outcome === "APPROVED") throw new ApiError(409, "This salary hold is no longer waiting for this approval");
    return;
  }
  const actorUserId = await actorOf(tx, request, outcome);
  if (outcome === "APPROVED") {
    await lockMonth(tx, hold.companyId, hold.month);
    const { run, paid } = await paidRun(tx, hold.companyId, hold.month);
    if (paid) throw new ApiError(409, `Salaries for ${hold.month} were paid while this hold waited; reject it instead`);
    const payslip = run && !hold.payslipId ? await tx.payslip.findUnique({ where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: hold.employeeId } }, select: { id: true } }) : null;
    await tx.salaryHold.update({ where: { id: hold.id }, data: { status: "HELD", ...(payslip ? { payslipId: payslip.id } : {}) } });
  } else {
    await tx.salaryHold.update({ where: { id: hold.id }, data: { status: outcome } });
  }
  await writeAudit({ companyId: hold.companyId, userId: actorUserId ?? undefined, action: outcome === "APPROVED" ? "SALARY_HELD" : `SALARY_HOLD_${outcome}`, entity: HOLD_ENTITY, entityId: hold.id, meta: { approvalRequestId: request.id, month: hold.month } }, tx);
}

/** SALARY_RELEASE finished: approved -> RELEASED; rejected or cancelled -> back to HELD. */
export async function applyReleaseOutcome(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const hold = await tx.salaryHold.findFirst({ where: { id: request.entityId, companyId: request.companyId } });
  if (!hold || hold.releaseApprovalId !== request.id || hold.status !== "RELEASE_PENDING") {
    if (outcome === "APPROVED") throw new ApiError(409, "This salary hold is no longer waiting for this release approval");
    return;
  }
  const actorUserId = await actorOf(tx, request, outcome);
  if (outcome === "APPROVED") {
    await tx.salaryHold.update({ where: { id: hold.id }, data: { status: "RELEASED", releasedById: actorUserId, releasedAt: new Date() } });
    await notifyEmployee(tx, hold.companyId, hold.employeeId, { type: "PAYROLL", title: `Your held salary for ${hold.month} has been released`, link: "/payroll" });
  } else {
    await tx.salaryHold.update({ where: { id: hold.id }, data: { status: "HELD" } });
  }
  await writeAudit({ companyId: hold.companyId, userId: actorUserId ?? undefined, action: outcome === "APPROVED" ? "SALARY_RELEASED" : `SALARY_RELEASE_${outcome}`, entity: HOLD_ENTITY, entityId: hold.id, meta: { approvalRequestId: request.id, month: hold.month } }, tx);
}

// ---------- Payroll engine hooks (signatures are relied on by the payroll run) ----------

/**
 * Link the live holds (PENDING, HELD, RELEASE_PENDING) of `month` to the
 * month's new payslips. Returns how many holds were linked.
 */
export async function attachHoldsToRun(tx: Prisma.TransactionClient, companyId: string, month: string, payslips: { id: string; employeeId: string }[]): Promise<number> {
  if (!payslips.length) return 0;
  const byEmployee = new Map(payslips.map((slip) => [slip.employeeId, slip.id]));
  const holds = await tx.salaryHold.findMany({
    where: { companyId, month, status: { in: [...LIVE_HOLD_STATUSES] }, employeeId: { in: [...byEmployee.keys()] } },
    select: { id: true, employeeId: true, payslipId: true },
  });
  let linked = 0;
  for (const hold of holds) {
    const payslipId = byEmployee.get(hold.employeeId)!;
    if (hold.payslipId !== payslipId) await tx.salaryHold.update({ where: { id: hold.id }, data: { payslipId } });
    linked++;
  }
  return linked;
}

/**
 * Payslips of a run that must not go out with the bank batch: their
 * employee's hold for the run's month is PENDING, HELD or RELEASE_PENDING
 * (whether or not the hold was linked to the payslip yet).
 */
export async function heldPayslipIds(tx: Prisma.TransactionClient, payrollRunId: string): Promise<string[]> {
  const run = await tx.payrollRun.findUnique({ where: { id: payrollRunId }, select: { companyId: true, month: true } });
  if (!run) return [];
  const holds = await tx.salaryHold.findMany({
    where: { companyId: run.companyId, month: run.month, status: { in: [...LIVE_HOLD_STATUSES] } },
    select: { employeeId: true, payslipId: true },
  });
  if (!holds.length) return [];
  const slips = await tx.payslip.findMany({
    where: { payrollRunId, OR: [{ id: { in: holds.map((h) => h.payslipId).filter((id): id is string => !!id) } }, { employeeId: { in: holds.map((h) => h.employeeId) } }] },
    select: { id: true },
  });
  return slips.map((slip) => slip.id);
}
