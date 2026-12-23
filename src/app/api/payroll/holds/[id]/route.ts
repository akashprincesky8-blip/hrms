import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { cancelApproval } from "@/lib/approvals";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { pendingApprovalOf, recordHoldPayment, requestRelease } from "@/lib/salary-hold";
import "@/lib/handlers/salary-hold";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("release"), reason: z.string().trim().min(10, "Reason must be at least 10 characters").max(1000) }),
  // Cancel the hold or release request that is waiting for approval (its requester or an ADMIN).
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(5, "Reason must be at least 5 characters").max(1000) }),
  z.object({ action: z.literal("paid"), paymentRef: z.string().trim().min(3, "Payment reference must be at least 3 characters").max(80), paidOn: dateOnlySchema }),
]);

export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "payroll.hold");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const d = parsed.data;
  const hold = await db.salaryHold.findFirst({
    where: { id, companyId: session.companyId, employee: { AND: [{ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] } },
    select: { id: true, status: true, holdApprovalId: true, releaseApprovalId: true },
  });
  if (!hold) return jsonError("Salary hold not found", 404);

  const updated = await db.$transaction(async (tx) => {
    if (d.action === "release") return requestRelease(tx, session, hold.id, d.reason);
    if (d.action === "paid") return recordHoldPayment(tx, session, hold.id, { paymentRef: d.paymentRef, paidOn: parseDateOnly(d.paidOn)! });
    const requestId = pendingApprovalOf(hold);
    if (!requestId) return null;
    await cancelApproval(tx, { requestId, session, reason: d.reason });
    return tx.salaryHold.findUniqueOrThrow({ where: { id: hold.id } });
  });
  if (!updated) return jsonError("Nothing is waiting for approval on this hold", 409);
  return Response.json({ hold: updated });
});
