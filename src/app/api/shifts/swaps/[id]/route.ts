import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee, personName } from "@/lib/notify";
import { cancelApproval, startApproval } from "@/lib/approvals";
import { isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { swappableDays, SWAP_ENTITY } from "@/lib/handlers/shift-swap";
import { companyTodayFor } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const bodySchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  reason: z.string().trim().max(1000).optional(),
});

const party = { select: { id: true, firstName: true, lastName: true, locationId: true, defaultShiftId: true, companyId: true, userId: true, status: true } } as const;

/**
 * accept / decline – the colleague, while the swap waits for them; accepting
 *   sends it to the SHIFT_SWAP approval.
 * cancel – the requester, any time before the final decision.
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid action"));
  const { action, reason } = parsed.data;
  const me = session.employeeId;
  if (!me) return jsonError("Your login is not linked to an employee record", 403);

  const swap = await db.shiftSwapRequest.findFirst({ where: { id, companyId: session.companyId }, include: { requester: party, target: party } });
  if (!swap || (swap.requesterId !== me && swap.targetId !== me)) return jsonError("Swap request not found", 404);
  if (swap.status !== "PENDING") return jsonError("This swap request was already decided", 409);
  const date = swap.date!;
  const dateText = date.toISOString().slice(0, 10);

  if (action === "cancel") {
    if (swap.requesterId !== me) return jsonError("Only the person who asked for the swap can cancel it", 403);
    const result = await db.$transaction(async (tx) => {
      if (swap.approvalRequestId) {
        // The approval engine runs the handler, which closes the swap.
        await cancelApproval(tx, { requestId: swap.approvalRequestId, session, reason: reason || "Withdrawn by the requester" });
      } else {
        const claimed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, status: "PENDING", approvalRequestId: null }, data: { status: "CANCELLED", decidedAt: new Date() } });
        if (claimed.count !== 1) throw new ApiError(409, "This swap request changed; reload and try again");
        await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_SWAP_CANCELLED", entity: SWAP_ENTITY, entityId: swap.id }, tx);
        await notifyEmployee(tx, session.companyId, swap.targetId, { type: "ATTENDANCE", title: `${personName(swap.requester)} withdrew their shift swap request`, body: dateText, link: "/shifts?tab=swaps" });
      }
      return tx.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } });
    });
    return Response.json({ swap: result });
  }

  if (swap.targetId !== me) return jsonError("Only the colleague asked can accept or decline", 403);
  if (swap.approvalRequestId) return jsonError("You already accepted this swap; it is waiting for approval", 409);

  if (action === "decline") {
    const result = await db.$transaction(async (tx) => {
      const claimed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, status: "PENDING", approvalRequestId: null }, data: { status: "REJECTED", decidedAt: new Date() } });
      if (claimed.count !== 1) throw new ApiError(409, "This swap request changed; reload and try again");
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_SWAP_DECLINED", entity: SWAP_ENTITY, entityId: swap.id, meta: { reason: reason ?? null } }, tx);
      await notifyEmployee(tx, session.companyId, swap.requesterId, { type: "ATTENDANCE", title: `${personName(swap.target)} declined your shift swap`, body: reason ? `${dateText}: ${reason}` : dateText, link: "/shifts?tab=swaps" });
      return tx.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } });
    });
    return Response.json({ swap: result });
  }

  // accept: the date and both schedules must still be as requested.
  const { today } = await companyTodayFor(session.companyId);
  if (date <= today) return jsonError("The swap date has passed", 409);
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  if (swap.requester.status === "EXITED") return jsonError(`${personName(swap.requester)} has exited`, 409);
  if (!swap.requester.userId) return jsonError(`${personName(swap.requester)} has no login`, 409);
  const { mine, theirs } = await swappableDays(db, session.companyId, swap.requester, swap.target, date);
  if (mine.shift!.id !== swap.fromShiftTypeId || theirs.shift!.id !== swap.toShiftTypeId) return jsonError("The roster for that date changed after the swap was requested; ask for a new swap", 409);

  const result = await db.$transaction(async (tx) => {
    const claimed = await tx.shiftSwapRequest.updateMany({ where: { id: swap.id, status: "PENDING", approvalRequestId: null }, data: { reason: swap.reason } });
    if (claimed.count !== 1) throw new ApiError(409, "This swap request changed; reload and try again");
    const approval = await startApproval(tx, {
      companyId: session.companyId,
      module: "SHIFT_SWAP",
      entityType: SWAP_ENTITY,
      entityId: swap.id,
      title: `Shift swap on ${dateText}: ${personName(swap.requester)} (${mine.shift!.code}) with ${personName(swap.target)} (${theirs.shift!.code})`,
      requesterUserId: swap.requester.userId!,
      subjectEmployeeId: swap.requesterId,
      locationId: swap.requester.locationId,
    });
    await tx.shiftSwapRequest.update({ where: { id: swap.id }, data: { approvalRequestId: approval.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_SWAP_ACCEPTED", entity: SWAP_ENTITY, entityId: swap.id, meta: { approvalRequestId: approval.id } }, tx);
    await notifyEmployee(tx, session.companyId, swap.requesterId, { type: "ATTENDANCE", title: `${personName(swap.target)} accepted your shift swap`, body: `${dateText} · sent for approval`, link: "/shifts?tab=swaps" });
    return tx.shiftSwapRequest.findUniqueOrThrow({ where: { id: swap.id } });
  });
  return Response.json({ swap: result });
});
