import { z } from "zod";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { cancelApproval } from "@/lib/approvals";
import { RECOVERY_ENTITY } from "@/lib/assets";
import "@/lib/handlers/asset-recovery";
import { requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";

type Ctx = { params: Promise<{ id: string }> };
const body = z.object({ action: z.enum(["cancel", "waive"]), reason: z.string().trim().min(3).max(500) });

/**
 * cancel: withdraw a PENDING recovery (its requester or an ADMIN, through the
 * approval engine; the handler marks it CANCELLED).
 * waive:  write off an APPROVED recovery that is not part of a settlement.
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { id } = await ctx.params;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Give a reason (at least 3 characters)"));
  const d = parsed.data;
  const session = await requireAuth();
  const scope = await requirePermission(session, "assets.manage", "PLANT");
  const employees = await scopedEmployeeWhere(session, scope);
  await db.$transaction(async (tx) => {
    const found = await tx.assetRecovery.findFirst({ where: { id, companyId: session.companyId, employee: allOf({ companyId: session.companyId }, employees) }, select: { id: true } });
    if (!found) throw new ApiError(404, "Recovery not found");
    await tx.$queryRaw`SELECT id FROM "AssetRecovery" WHERE id = ${id} FOR UPDATE`;
    const recovery = await tx.assetRecovery.findUniqueOrThrow({ where: { id } });
    if (d.action === "cancel") {
      if (recovery.status !== "PENDING" || !recovery.approvalRequestId) throw new ApiError(409, "Only a recovery awaiting approval can be cancelled");
      await cancelApproval(tx, { requestId: recovery.approvalRequestId, session, reason: d.reason });
      return;
    }
    if (recovery.status !== "APPROVED") throw new ApiError(409, "Only an approved recovery can be waived; cancel a pending one instead");
    if (recovery.exitCaseId) throw new ApiError(409, "This recovery is part of a full and final settlement; reject that settlement first");
    if (session.employeeId && recovery.employeeId === session.employeeId) throw new ApiError(403, "You cannot waive a recovery raised against yourself");
    await tx.assetRecovery.update({ where: { id }, data: { status: "WAIVED", note: [recovery.note, `Waived: ${d.reason}`].filter(Boolean).join(" | ").slice(0, 1000) } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ASSET_RECOVERY_WAIVED", entity: RECOVERY_ENTITY, entityId: id, meta: { reason: d.reason, approvedAmount: Number(recovery.approvedAmount ?? 0) } }, tx);
  });
  return Response.json({ ok: true });
});
