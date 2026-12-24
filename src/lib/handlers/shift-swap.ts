import type { ApprovalRequest, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { db } from "../db";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { companyToday } from "../approvals";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "../attendance";
import { buildCalendar, type CalendarDay } from "../shift-rotation";
import { writeAudit } from "../audit";
import { notifyEmployee, personName } from "../notify";

/**
 * Shift swap: an employee asks a colleague (same company and plant) to trade
 * shifts for one future date; the colleague accepts or declines; an accepted
 * swap goes through the SHIFT_SWAP approval. Approval writes two one-day
 * roster rows (ShiftAssignment) that trade the shifts; rejection or
 * cancellation just closes the request.
 *
 * Status: PENDING with no approvalRequestId = waiting for the colleague;
 * PENDING with one = waiting for approvers; then APPROVED/REJECTED/CANCELLED.
 *
 * The colleague is a party to the swap: they are removed from the approval
 * chain when it starts (partiesOf) and refused if they try to decide it.
 * A swap can be approved only before its date (company calendar); on or
 * after the date it can only be rejected, and the shift-swap-expiry job
 * cancels whatever is still pending (src/lib/jobs/shift-swap-expiry.ts).
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

export const SWAP_ENTITY = "ShiftSwapRequest";
const LINK = "/shifts?tab=swaps";

const DAY_PROBLEM: Partial<Record<CalendarDay["status"], string>> = {
  HOLIDAY: "is a holiday",
  WEEK_OFF: "is a week-off",
  LEAVE: "is on approved leave",
  UNSCHEDULED: "has no shift",
};

export interface SwapParty { id: string; firstName: string; lastName: string; locationId: string | null; defaultShiftId: string | null; companyId: string }

/**
 * Both people's resolved day, or a 409 naming why the date cannot be swapped:
 * each must be scheduled on a shift (not a week-off, holiday or leave), not on
 * a client-site duty (that outranks the roster), and on different shifts.
 */
export async function swappableDays(client: Client, companyId: string, requester: SwapParty, target: SwapParty, date: Date): Promise<{ mine: CalendarDay; theirs: CalendarDay }> {
  const settings = await getCompanySettings(companyId, client);
  const calendar = await buildCalendar(companyId, [requester, target], date, date, settings.weekOffDay, client);
  const mine = calendar.get(requester.id)?.[0];
  const theirs = calendar.get(target.id)?.[0];
  if (!mine || !theirs) throw new ApiError(404, "Employee not found");
  for (const [person, day] of [[requester, mine], [target, theirs]] as const) {
    const who = person.id === requester.id ? "Your day" : `${personName(person)}'s day`;
    const problem = DAY_PROBLEM[day.status];
    if (problem) throw new ApiError(409, `${who} ${problem} on that date; only two scheduled shifts can be swapped`);
    if (day.source === "SITE") throw new ApiError(409, `${who} is a client-site duty on that date and cannot be swapped`);
  }
  if (mine.shift!.id === theirs.shift!.id) throw new ApiError(409, "You are both on the same shift that day; there is nothing to swap");
  return { mine, theirs };
}

async function loadSwap(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== SWAP_ENTITY) throw new ApiError(400, "This approval is not a shift swap");
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ShiftSwapRequest" WHERE id = ${request.entityId} AND "companyId" = ${request.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Shift swap request not found");
  const swap = await tx.shiftSwapRequest.findUniqueOrThrow({
    where: { id: request.entityId },
    include: {
      requester: { select: { id: true, firstName: true, lastName: true, locationId: true, defaultShiftId: true, companyId: true, userId: true } },
      target: { select: { id: true, firstName: true, lastName: true, locationId: true, defaultShiftId: true, companyId: true, userId: true } },
    },
  });
  if (swap.requester.companyId !== request.companyId || swap.target.companyId !== request.companyId) throw new ApiError(404, "Shift swap request not found");
  return swap;
}

async function close(tx: Tx, request: ApprovalRequest, status: "REJECTED" | "CANCELLED") {
  const swap = await loadSwap(tx, request);
  if (swap.status !== "PENDING") return;
  await tx.shiftSwapRequest.update({ where: { id: swap.id }, data: { status, decidedAt: new Date() } });
  await writeAudit({ companyId: request.companyId, action: `SHIFT_SWAP_${status}`, entity: SWAP_ENTITY, entityId: swap.id, meta: { approvalRequestId: request.id } }, tx);
  const date = swap.date?.toISOString().slice(0, 10) ?? "";
  const note = { type: "ATTENDANCE", title: `Shift swap ${status === "REJECTED" ? "rejected" : "cancelled"}`, body: `${personName(swap.requester)} with ${personName(swap.target)} on ${date}`, link: LINK };
  // The approval engine already tells the requester; tell the colleague.
  await notifyEmployee(tx, request.companyId, swap.targetId, note);
}

export const shiftSwapHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const swap = await loadSwap(tx, request);
    if (swap.status !== "PENDING" || !swap.date || !swap.fromShiftTypeId || !swap.toShiftTypeId) throw new ApiError(409, "This shift swap is no longer pending");
    if (swap.date.getTime() <= (await companyToday(tx, request.companyId)).getTime()) {
      throw new ApiError(409, "The swap date has arrived or passed; it can no longer be approved. Reject it instead");
    }
    // The colleague agreed to the swap; they must not also approve it.
    const byTarget = swap.target.userId
      ? await tx.approvalAction.count({ where: { requestId: request.id, actorUserId: swap.target.userId, decision: "APPROVED" } })
      : 0;
    if (byTarget) throw new ApiError(403, "The colleague in a shift swap cannot approve it");
    if (await isDateInLockedPayroll(request.companyId, swap.date)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);
    // Serialise roster writes for both people (same order everywhere).
    for (const id of [swap.requesterId, swap.targetId].sort()) {
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${id} AND "companyId" = ${request.companyId} FOR UPDATE`;
    }
    const { mine, theirs } = await swappableDays(tx, request.companyId, swap.requester, swap.target, swap.date);
    if (mine.shift!.id !== swap.fromShiftTypeId || theirs.shift!.id !== swap.toShiftTypeId) {
      throw new ApiError(409, "The roster for that date changed after the swap was requested; reject this request and ask for a new one");
    }
    const shifts = await tx.shiftType.findMany({ where: { id: { in: [swap.fromShiftTypeId, swap.toShiftTypeId] }, companyId: request.companyId }, select: { id: true, locationId: true } });
    if (shifts.length !== 2) throw new ApiError(404, "Shift not found");
    for (const [employee, shiftId] of [[swap.requester, swap.toShiftTypeId], [swap.target, swap.fromShiftTypeId]] as const) {
      const plant = shifts.find((s) => s.id === shiftId)!.locationId;
      if (plant && plant !== employee.locationId) throw new ApiError(409, `${personName(employee)} is not at the plant of the shift they would take`);
    }
    const mineRow = await tx.shiftAssignment.create({ data: { employeeId: swap.requesterId, shiftTypeId: swap.toShiftTypeId, startDate: swap.date, endDate: swap.date, isRecurring: false } });
    const theirRow = await tx.shiftAssignment.create({ data: { employeeId: swap.targetId, shiftTypeId: swap.fromShiftTypeId, startDate: swap.date, endDate: swap.date, isRecurring: false } });
    await tx.shiftSwapRequest.update({ where: { id: swap.id }, data: { status: "APPROVED", decidedAt: new Date(), assignmentId: mineRow.id } });
    await writeAudit({
      companyId: request.companyId, action: "SHIFT_SWAP_APPLIED", entity: SWAP_ENTITY, entityId: swap.id,
      meta: { approvalRequestId: request.id, date: swap.date.toISOString().slice(0, 10), assignments: [mineRow.id, theirRow.id], requesterShift: swap.toShiftTypeId, targetShift: swap.fromShiftTypeId },
    }, tx);
    await notifyEmployee(tx, request.companyId, swap.targetId, { type: "ATTENDANCE", title: "Shift swap approved", body: `${personName(swap.requester)} with ${personName(swap.target)} on ${swap.date.toISOString().slice(0, 10)}`, link: LINK });
  },
  onRejected: (tx, request) => close(tx, request, "REJECTED"),
  onCancelled: (tx, request) => close(tx, request, "CANCELLED"),
  describe: (request) => request.title,
  async partiesOf(tx, record) {
    if (record.entityType !== SWAP_ENTITY) return [];
    const swap = await tx.shiftSwapRequest.findFirst({ where: { id: record.entityId, companyId: record.companyId }, select: { target: { select: { userId: true } }, requester: { select: { userId: true } } } });
    return [swap?.target.userId, swap?.requester.userId].filter((id): id is string => !!id);
  },
};

registerApprovalHandler("SHIFT_SWAP", shiftSwapHandler);
