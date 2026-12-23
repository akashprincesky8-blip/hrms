import { z } from "zod";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { RECOVERY_STATUS_LABELS } from "@/lib/assets";
import { requirePermission } from "@/lib/permissions";

/**
 * "My assets": assets issued to the signed-in employee (open and returned)
 * and recoveries raised against them. POST acknowledges receipt of an open
 * issue (only the employee it was issued to).
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  await requirePermission(session, "assets.view");
  const me = session.employeeId;
  if (!me) return Response.json({ assignments: [], recoveries: [] });
  const [assignments, recoveries] = await Promise.all([
    db.assetAssignment.findMany({
      where: { employeeId: me, asset: { companyId: session.companyId } },
      include: { asset: { select: { id: true, name: true, category: true, assetTag: true, serialNumber: true } } },
      orderBy: [{ assignedAt: "desc" }], take: 200,
    }),
    db.assetRecovery.findMany({ where: { companyId: session.companyId, employeeId: me }, orderBy: { createdAt: "desc" }, take: 200 }),
  ]);
  const names = new Map((await db.asset.findMany({ where: { companyId: session.companyId, id: { in: recoveries.map((r) => r.assetId) } }, select: { id: true, name: true, assetTag: true } })).map((a) => [a.id, a]));
  return Response.json({
    assignments: assignments.map((a) => ({
      id: a.id, asset: a.asset, assignedAt: a.assignedAt, dueBackOn: a.dueBackOn?.toISOString().slice(0, 10) ?? null,
      conditionAtIssue: a.conditionAtIssue ?? a.condition, acknowledgedAt: a.acknowledgedAt, returnedAt: a.returnedAt, conditionAtReturn: a.conditionAtReturn,
    })),
    recoveries: recoveries.map((r) => ({
      id: r.id, asset: names.get(r.assetId) ?? null, reason: r.reason, status: r.status, statusLabel: RECOVERY_STATUS_LABELS[r.status],
      proposedAmount: Number(r.proposedAmount), approvedAmount: r.approvedAmount == null ? null : Number(r.approvedAmount),
      lines: Array.isArray((r.workingJson as { lines?: unknown })?.lines) ? (r.workingJson as { lines: string[] }).lines : [],
      createdAt: r.createdAt,
    })),
  }, { headers: { "Cache-Control": "private, no-store" } });
});

const body = z.object({ action: z.literal("acknowledge").default("acknowledge"), assignmentId: z.string().trim().min(1).max(64) });

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "assets.view");
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Choose the asset to acknowledge");
  const me = session.employeeId;
  if (!me) throw new ApiError(403, "Only an employee can acknowledge an asset");
  await db.$transaction(async (tx) => {
    const claimed = await tx.assetAssignment.updateMany({
      where: { id: parsed.data.assignmentId, employeeId: me, returnedAt: null, acknowledgedAt: null, asset: { companyId: session.companyId } },
      data: { acknowledgedAt: new Date() },
    });
    if (claimed.count !== 1) throw new ApiError(409, "This asset is not waiting for your acknowledgement");
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ASSET_ACKNOWLEDGED", entity: "AssetAssignment", entityId: parsed.data.assignmentId }, tx);
  });
  return Response.json({ ok: true });
});
