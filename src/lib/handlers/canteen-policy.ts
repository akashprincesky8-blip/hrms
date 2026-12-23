import type { ApprovalRequest, CanteenMeal, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { writeAudit } from "../audit";
import { assertPayrollOpen } from "../statutory-rules";
import { CANTEEN_MEAL_ENTITY, clashMessage, clashingRates, closingDay, lockMealCode, rateToClose } from "../canteen";

/**
 * CANTEEN_POLICY approvals for a proposed meal rate (CanteenMeal):
 *   approve -> APPROVED; the earlier approved rate of the same code and plant
 *              that is still running is closed the day before the new one
 *              starts. Refused (409) when another approved rate starts inside
 *              the new range, when meals were already recorded at the old
 *              rate on or after the new start, or when payroll for those
 *              months is processing or done.
 *   reject  -> REJECTED; cancel -> CANCELLED.
 * The engine already tells the proposer about the decision.
 */

type Tx = Prisma.TransactionClient;
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function lockMeal(tx: Tx, request: ApprovalRequest): Promise<CanteenMeal> {
  if (request.entityType !== CANTEEN_MEAL_ENTITY) throw new ApiError(400, "This approval is not a canteen rate");
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "CanteenMeal" WHERE id = ${request.entityId} AND "companyId" = ${request.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Canteen rate not found");
  return tx.canteenMeal.findUniqueOrThrow({ where: { id: request.entityId } });
}

async function close(tx: Tx, request: ApprovalRequest, status: "REJECTED" | "CANCELLED") {
  const meal = await lockMeal(tx, request);
  if (meal.status !== "PENDING") return;
  await tx.canteenMeal.update({ where: { id: meal.id }, data: { status } });
  await writeAudit({ companyId: request.companyId, action: `CANTEEN_RATE_${status}`, entity: CANTEEN_MEAL_ENTITY, entityId: meal.id, meta: { approvalRequestId: request.id, code: meal.code, locationId: meal.locationId } }, tx);
}

export const canteenPolicyHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const meal = await lockMeal(tx, request);
    if (meal.status !== "PENDING") throw new ApiError(409, "This canteen rate is no longer pending");
    await lockMealCode(tx, meal.companyId, meal.code, meal.locationId);

    const clash = (await clashingRates(tx, meal))[0];
    if (clash) throw new ApiError(409, clashMessage(clash));
    const previous = await rateToClose(tx, meal);
    if (previous) {
      const recorded = await tx.canteenConsumption.count({ where: { mealId: previous.id, date: { gte: meal.effectiveFrom } } });
      if (recorded) {
        throw new ApiError(409, `${recorded} meal(s) were already recorded at the current rate on or after ${iso(meal.effectiveFrom)}. Delete them first or approve a later start date.`);
      }
    }
    await assertPayrollOpen(tx, meal.companyId, meal.effectiveFrom, previous ? previous.effectiveTo : meal.effectiveTo, "Changing this canteen rate");

    if (previous) await tx.canteenMeal.update({ where: { id: previous.id }, data: { effectiveTo: closingDay(meal.effectiveFrom) } });
    await tx.canteenMeal.update({ where: { id: meal.id }, data: { status: "APPROVED" } });
    await writeAudit({
      companyId: meal.companyId, action: "CANTEEN_RATE_APPROVED", entity: CANTEEN_MEAL_ENTITY, entityId: meal.id,
      meta: {
        approvalRequestId: request.id, code: meal.code, locationId: meal.locationId, effectiveFrom: iso(meal.effectiveFrom),
        effectiveTo: meal.effectiveTo ? iso(meal.effectiveTo) : null, closed: previous ? { id: previous.id, effectiveTo: iso(closingDay(meal.effectiveFrom)) } : null,
      },
    }, tx);
  },
  onRejected: (tx, request) => close(tx, request, "REJECTED"),
  onCancelled: (tx, request) => close(tx, request, "CANCELLED"),
  describe: (request) => request.title,
};

registerApprovalHandler("CANTEEN_POLICY", canteenPolicyHandler);
