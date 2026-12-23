import type { AssetRecoveryStatus } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { RECOVERY_STATUS_LABELS, RETURN_CONDITIONS, proposeRecovery, workingForAssignment, type ReturnCondition } from "@/lib/assets";
import { companyDay } from "@/lib/lifecycle";
import { requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";

const STATUSES = Object.keys(RECOVERY_STATUS_LABELS) as AssetRecoveryStatus[];

/**
 * Asset recoveries of employees in the session's assets.manage scope.
 *   GET                         list (?status=)
 *   GET ?preview=<assignmentId>  the computed working and cap for a closed
 *                                asset issue (?condition= overrides the
 *                                condition at return), nothing is created
 *   POST                        propose: { assignmentId, proposedAmount?, note?, reason? }
 *                                (defaults to the cap; a lower figure needs a note)
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "assets.manage", "PLANT");
  const employees = await scopedEmployeeWhere(session, scope);
  const params = new URL(req.url).searchParams;
  const preview = params.get("preview")?.trim();
  if (preview) {
    const assignment = await db.assetAssignment.findFirst({ where: { id: preview, asset: { companyId: session.companyId }, employee: allOf({ companyId: session.companyId }, employees) }, select: { id: true, conditionAtReturn: true, returnedAt: true } });
    if (!assignment) return jsonError("Asset issue not found", 404);
    const asked = params.get("condition");
    const condition = (RETURN_CONDITIONS as readonly string[]).includes(asked ?? "") ? (asked as ReturnCondition) : (assignment.conditionAtReturn as ReturnCondition | null);
    if (!condition || !(RETURN_CONDITIONS as readonly string[]).includes(condition)) return jsonError("Record the condition at return first");
    const { working, policySource } = await workingForAssignment(db, session.companyId, preview, condition, await companyDay(session.companyId));
    return Response.json({ working, policySource }, { headers: { "Cache-Control": "private, no-store" } });
  }
  const status = params.get("status") as AssetRecoveryStatus | null;
  const rows = await db.assetRecovery.findMany({
    where: { companyId: session.companyId, employee: allOf({ companyId: session.companyId }, employees), ...(status && STATUSES.includes(status) ? { status } : {}) },
    include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true } } },
    orderBy: { createdAt: "desc" }, take: 500,
  });
  const assets = new Map((await db.asset.findMany({ where: { companyId: session.companyId, id: { in: rows.map((r) => r.assetId) } }, select: { id: true, name: true, assetTag: true } })).map((a) => [a.id, a]));
  return Response.json({
    recoveries: rows.map((r) => {
      const w = (r.workingJson ?? {}) as { lines?: string[]; cap?: number; condition?: string; lowered?: boolean };
      return {
        id: r.id, assetId: r.assetId, asset: assets.get(r.assetId) ?? null, assignmentId: r.assignmentId,
        employee: { id: r.employee.id, employeeCode: r.employee.employeeCode, name: `${r.employee.firstName} ${r.employee.lastName}`.trim(), status: r.employee.status },
        reason: r.reason, status: r.status, statusLabel: RECOVERY_STATUS_LABELS[r.status], serviceMonths: r.serviceMonths,
        bookValue: Number(r.bookValue), conditionFactor: Number(r.conditionFactor), proposedAmount: Number(r.proposedAmount),
        approvedAmount: r.approvedAmount == null ? null : Number(r.approvedAmount), cap: w.cap ?? null, condition: w.condition ?? null, lowered: !!w.lowered,
        lines: Array.isArray(w.lines) ? w.lines : [], note: r.note, exitCaseId: r.exitCaseId, approvalRequestId: r.approvalRequestId,
        requestedById: r.requestedById, mine: r.requestedById === session.sub, createdAt: r.createdAt,
      };
    }),
    statuses: STATUSES.map((value) => ({ value, label: RECOVERY_STATUS_LABELS[value] })),
    admin: session.role === "ADMIN",
  }, { headers: { "Cache-Control": "private, no-store" } });
});

const propose = z.object({
  assignmentId: z.string().trim().min(1).max(64),
  proposedAmount: z.number().positive().max(99999999).multipleOf(0.01).optional(),
  note: z.string().trim().max(500).optional(),
  reason: z.string().trim().min(3).max(200).optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "assets.manage", "PLANT");
  const parsed = propose.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the recovery details"));
  const d = parsed.data;
  const employees = await scopedEmployeeWhere(session, scope);
  const today = await companyDay(session.companyId);
  const result = await db.$transaction(async (tx) => {
    const assignment = await tx.assetAssignment.findFirst({ where: { id: d.assignmentId, asset: { companyId: session.companyId }, employee: allOf({ companyId: session.companyId }, employees) } });
    if (!assignment) throw new ApiError(404, "Asset issue not found");
    if (!assignment.returnedAt || !assignment.conditionAtReturn) throw new ApiError(409, "Return the asset or mark it lost before raising a recovery");
    if (!(RETURN_CONDITIONS as readonly string[]).includes(assignment.conditionAtReturn)) throw new ApiError(409, "Unknown condition at return");
    const r = await proposeRecovery(tx, {
      companyId: session.companyId, actorUserId: session.sub, assignmentId: assignment.id, condition: assignment.conditionAtReturn as ReturnCondition,
      proposedAmount: d.proposedAmount ?? null, note: d.note, reason: d.reason, today,
    });
    if (!r.recovery) throw new ApiError(409, "Nothing is recoverable for this asset under the asset policy");
    return r;
  });
  return Response.json({ recovery: { id: result.recovery!.id, status: result.recovery!.status, proposedAmount: Number(result.recovery!.proposedAmount), approvalRequestId: result.recovery!.approvalRequestId }, working: result.working }, { status: 201 });
});
