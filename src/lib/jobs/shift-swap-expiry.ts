import { registerJob, type JobDb } from "../scheduler";
import { writeAudit } from "../audit";
import { notifyEmployee } from "../notify";
import { systemCancelApproval } from "../approvals";
import { SWAP_ENTITY } from "../handlers/shift-swap";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Shift swap expiry (per company, on the company's own calendar date).
 *
 * A swap can be accepted and approved only before its date. A request still
 * PENDING on or after that date is closed as CANCELLED:
 *   - waiting for approvers: its SHIFT_SWAP approval is cancelled by the
 *     system ("SYSTEM" action, audited APPROVAL_EXPIRED); the swap handler
 *     then closes the swap and tells the colleague, the engine tells the
 *     requester and the approvers;
 *   - waiting for the colleague: the swap is closed directly and both people
 *     are told.
 * Each expired swap is audited SHIFT_SWAP_EXPIRED. Nothing is approved and
 * no roster row is written.
 *
 * Idempotent: only PENDING rows are touched, each claim is conditional.
 */

const LIMIT = 500;
const LINK = "/shifts?tab=swaps";

export interface SwapExpiryResult { due: number; expired: number; approvalsCancelled: number; [key: string]: number }

export async function expireShiftSwaps(db: JobDb, companyId: string, now: Date = new Date()): Promise<SwapExpiryResult> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const today = dateOnlyInTimeZone(now, company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata");
  const due = await db.shiftSwapRequest.findMany({
    where: { companyId, status: "PENDING", date: { lte: today } },
    select: { id: true, requesterId: true, targetId: true, approvalRequestId: true, date: true },
    orderBy: { date: "asc" },
    take: LIMIT,
  });
  const result: SwapExpiryResult = { due: due.length, expired: 0, approvalsCancelled: 0 };
  for (const swap of due) {
    const date = swap.date ? swap.date.toISOString().slice(0, 10) : "";
    await db.$transaction(async (tx) => {
      let viaApproval = false;
      if (swap.approvalRequestId) {
        const cancelled = await systemCancelApproval(tx, {
          requestId: swap.approvalRequestId, companyId, actorUserId: null, action: "APPROVAL_EXPIRED",
          reason: `The swap date (${date}) arrived before a decision`,
        });
        viaApproval = !!cancelled;
        if (cancelled) result.approvalsCancelled++;
      }
      // Not yet accepted (or its approval already closed): close the swap itself.
      const claimed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, status: "PENDING" }, data: { status: "CANCELLED", decidedAt: new Date() } });
      const closed = viaApproval || claimed.count === 1;
      if (!closed) return;
      if (!viaApproval) {
        const note = { type: "ATTENDANCE", title: "Shift swap request expired", body: `The swap for ${date} was not completed before the date`, link: LINK };
        await notifyEmployee(tx, companyId, swap.requesterId, note);
        await notifyEmployee(tx, companyId, swap.targetId, note);
      }
      await writeAudit({ companyId, action: "SHIFT_SWAP_EXPIRED", entity: SWAP_ENTITY, entityId: swap.id, meta: { date, approvalRequestId: swap.approvalRequestId } }, tx);
      result.expired++;
    });
  }
  return result;
}

export default registerJob({
  name: "shift-swap-expiry",
  label: "Expire shift swaps past their date",
  perCompany: true,
  timeoutMinutes: 15,
  run: ({ db, companyId, now }) => expireShiftSwaps(db, companyId!, now),
});
