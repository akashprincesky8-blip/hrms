import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { assertPayrollOpen } from "@/lib/statutory-rules";

type Ctx = { params: Promise<{ id: string }> };

/** Delete an entry that payroll has not billed, while its month is still open. */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.record", "PLANT");
  const { id } = await ctx.params;
  const visible = await db.canteenConsumption.findFirst({
    where: { id, companyId: session.companyId, employee: { AND: [{ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] } },
    select: { id: true, date: true },
  });
  if (!visible) return jsonError("Canteen entry not found", 404);
  await db.$transaction(async (tx) => {
    await assertPayrollOpen(tx, session.companyId, visible.date, visible.date, "Deleting this canteen entry");
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "CanteenConsumption" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
    if (!rows.length) throw new ApiError(404, "Canteen entry not found");
    const entry = await tx.canteenConsumption.findUniqueOrThrow({ where: { id } });
    if (entry.payslipId) throw new ApiError(409, "This entry is already deducted on a payslip");
    await tx.canteenConsumption.delete({ where: { id } });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "CANTEEN_CONSUMPTION_DELETED", entity: "CanteenConsumption", entityId: id,
      meta: { employeeId: entry.employeeId, date: entry.date.toISOString().slice(0, 10), mealCode: entry.mealCode, quantity: entry.quantity, amount: Number(entry.amount) },
    }, tx);
  });
  return Response.json({ deleted: true });
});
