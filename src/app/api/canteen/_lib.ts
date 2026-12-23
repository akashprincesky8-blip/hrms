/** Shared by the canteen routes (not a route file). */
import type { CanteenMeal, PermissionScope, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { plantIdsFor } from "@/lib/plant-scope";

type Session = { companyId: string; role: string; sub: string; employeeId?: string | null };

/**
 * Plants a `canteen.manage` holder may set rates for: null = every plant
 * (and the all-plants rate). PLANT scope without plant rows means the plant
 * of the user's own employee record.
 */
export async function ratePlants(session: Session, scope: PermissionScope): Promise<string[] | null> {
  const ids = await plantIdsFor(session);
  if (scope === "COMPANY" || ids) return ids;
  if (!session.employeeId) return [];
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId ? [own.locationId] : [];
}

/** Meals whose plant the viewer may see: their plants' rates plus the all-plants ones. */
export function mealPlantWhere(plants: string[] | null): Prisma.CanteenMealWhereInput {
  return plants ? { OR: [{ locationId: null }, { locationId: { in: plants } }] } : {};
}

const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export function serializeMeal(meal: CanteenMeal & { location?: { id: string; name: string } | null }) {
  return {
    id: meal.id, code: meal.code, name: meal.name, locationId: meal.locationId, location: meal.location ?? null,
    employeeRate: Number(meal.employeeRate), employerSubsidy: Number(meal.employerSubsidy),
    effectiveFrom: iso(meal.effectiveFrom), effectiveTo: iso(meal.effectiveTo), status: meal.status,
    approvalRequestId: meal.approvalRequestId, createdAt: meal.createdAt,
  };
}

export const consumptionEmployeeSelect = {
  id: true, employeeCode: true, firstName: true, lastName: true, locationId: true, location: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;
