import { z } from "zod";
import type { PayrollChangeStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { startApproval } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { CANTEEN_MEAL_ENTITY, MEAL_CODE_RE, clashMessage, clashingRates, lockMealCode, normalizeMealCode } from "@/lib/canteen";
import { mealPlantWhere, ratePlants, serializeMeal } from "../_lib";

const STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED"] as const;

/**
 * Meal rates. Rate managers (`canteen.manage`) see every rate of their plants
 * in any status; everyone else with canteen access sees approved rates only.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const [manage, record, view] = await Promise.all([
    permissionScope(session, "canteen.manage"), permissionScope(session, "canteen.record"), permissionScope(session, "canteen.view"),
  ]);
  if (manage === "NONE" && record === "NONE") await requirePermission(session, "canteen.view", "OWN");
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  if (status && !(STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  const canManage = manage !== "NONE";
  const plants = await ratePlants(session, canManage ? manage : record !== "NONE" ? record : "COMPANY");
  const meals = await db.canteenMeal.findMany({
    where: {
      companyId: session.companyId, ...mealPlantWhere(plants),
      ...(canManage ? (status ? { status: status as PayrollChangeStatus } : {}) : { status: "APPROVED" }),
    },
    include: { location: { select: { id: true, name: true } } },
    orderBy: [{ code: "asc" }, { effectiveFrom: "desc" }],
    take: 1000,
  });
  const locations = await db.location.findMany({
    where: { companyId: session.companyId, ...(plants ? { id: { in: plants } } : {}) },
    select: { id: true, name: true, code: true }, orderBy: { name: "asc" },
  });
  return Response.json({
    meals: meals.map(serializeMeal),
    locations,
    viewer: { canManage, canRecord: record !== "NONE", canView: view !== "NONE", allPlants: plants === null, sub: session.sub, admin: session.role === "ADMIN" },
  });
});

const money = (label: string) => z.number({ message: `${label} must be a number` }).min(0, `${label} cannot be negative`).max(99_999, `${label} is too large`);
const createSchema = z.object({
  code: z.string().trim().transform(normalizeMealCode).refine((v) => MEAL_CODE_RE.test(v), "Meal code: letters, digits, - or _, up to 20 characters"),
  name: z.string().trim().min(1, "Enter the meal name").max(80),
  employeeRate: money("Employee rate"),
  employerSubsidy: money("Employer subsidy").default(0),
  locationId: z.string().trim().min(1).max(64).nullish(),
  effectiveFrom: dateOnlySchema,
  effectiveTo: dateOnlySchema.nullish(),
});

/** Propose a meal rate: PENDING until the CANTEEN_POLICY approval. */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.manage", "PLANT");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the meal rate"));
  const d = parsed.data;
  if (d.effectiveTo && d.effectiveTo < d.effectiveFrom) return jsonError("The end date cannot be before the start date");
  const locationId = d.locationId ?? null;
  const plants = await ratePlants(session, scope);
  if (!locationId && plants) return jsonError("You may set rates only for your own plants; choose a plant", 403);
  let plantName = "all plants";
  if (locationId) {
    const location = await db.location.findFirst({ where: { id: locationId, companyId: session.companyId }, select: { id: true, name: true } });
    if (!location || (plants && !plants.includes(location.id))) return jsonError("Plant not found", 404);
    plantName = location.name;
  }
  const effectiveFrom = parseDateOnly(d.effectiveFrom)!;
  const effectiveTo = d.effectiveTo ? parseDateOnly(d.effectiveTo) : null;

  const meal = await db.$transaction(async (tx) => {
    await lockMealCode(tx, session.companyId, d.code, locationId);
    const clash = (await clashingRates(tx, { companyId: session.companyId, code: d.code, locationId, effectiveFrom, effectiveTo }))[0];
    if (clash) throw new ApiError(409, clashMessage(clash));
    await assertPayrollOpen(tx, session.companyId, effectiveFrom, effectiveTo, "This canteen rate");
    const created = await tx.canteenMeal.create({
      data: {
        companyId: session.companyId, locationId, code: d.code, name: d.name, employeeRate: d.employeeRate, employerSubsidy: d.employerSubsidy,
        effectiveFrom, effectiveTo, createdById: session.sub,
      },
    });
    const approval = await startApproval(tx, {
      companyId: session.companyId, module: "CANTEEN_POLICY", entityType: CANTEEN_MEAL_ENTITY, entityId: created.id,
      title: `Canteen rate: ${d.name} (${d.code}) at ${plantName} from ${d.effectiveFrom}`,
      requesterUserId: session.sub, amount: d.employeeRate, locationId,
    });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "CANTEEN_RATE_PROPOSED", entity: CANTEEN_MEAL_ENTITY, entityId: created.id,
      meta: { code: d.code, locationId, employeeRate: d.employeeRate, employerSubsidy: d.employerSubsidy, effectiveFrom: d.effectiveFrom, effectiveTo: d.effectiveTo ?? null, approvalRequestId: approval.id },
    }, tx);
    return tx.canteenMeal.update({ where: { id: created.id }, data: { approvalRequestId: approval.id }, include: { location: { select: { id: true, name: true } } } });
  });
  return Response.json({ meal: serializeMeal(meal) }, { status: 201 });
});
