import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { cancelApproval } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { withdrawApprovedIncrement } from "@/lib/handlers/increment";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({
  action: z.enum(["cancel", "withdraw"]),
  reason: z.string().trim().min(5, "Reason must be at least 5 characters").max(1000),
});

/**
 * cancel   – a PENDING proposal, by its proposer or an ADMIN (through the approval engine)
 * withdraw – an APPROVED increment not yet in effect, by compensation.manage
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const { action, reason } = parsed.data;

  const scope = action === "withdraw"
    ? await requirePermission(session, "compensation.manage")
    : await permissionScope(session, "payroll.increments.propose");
  const increment = await db.salaryIncrement.findFirst({
    where: { id, companyId: session.companyId, employee: { AND: [await scopedEmployeeWhere(session, scope === "NONE" ? "OWN" : scope)] } },
    select: { id: true, status: true, approvalRequestId: true, requestedById: true },
  });
  // Proposers may always cancel their own pending proposal, even outside their current scope.
  const own = increment ?? await db.salaryIncrement.findFirst({ where: { id, companyId: session.companyId, requestedById: session.sub }, select: { id: true, status: true, approvalRequestId: true, requestedById: true } });
  if (!own) return jsonError("Increment not found", 404);

  if (action === "cancel") {
    if (own.status !== "PENDING" || !own.approvalRequestId) return jsonError("Only a pending proposal can be cancelled", 409);
    await db.$transaction((tx) => cancelApproval(tx, { requestId: own.approvalRequestId!, session, reason }));
  } else {
    if (!increment) return jsonError("Increment not found", 404);
    await db.$transaction((tx) => withdrawApprovedIncrement(tx, session, increment.id, reason));
  }
  const updated = await db.salaryIncrement.findUnique({ where: { id: own.id }, select: { id: true, status: true } });
  if (!updated) throw new ApiError(404, "Increment not found");
  return Response.json({ increment: updated });
});
