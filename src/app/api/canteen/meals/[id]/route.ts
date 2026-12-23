import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { cancelApproval } from "@/lib/approvals";
import { requirePermission } from "@/lib/permissions";
import "@/lib/handlers/canteen-policy";
import { mealPlantWhere, ratePlants, serializeMeal } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({ action: z.literal("cancel"), reason: z.string().trim().min(1, "Give a reason").max(1000) });

/** Withdraw a pending rate proposal (its proposer or an administrator, as the approval engine allows). */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.manage", "PLANT");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const meal = await db.canteenMeal.findFirst({ where: { id, companyId: session.companyId, ...mealPlantWhere(await ratePlants(session, scope)) } });
  if (!meal) return jsonError("Canteen rate not found", 404);
  if (meal.status !== "PENDING" || !meal.approvalRequestId) return jsonError("Only a pending rate can be withdrawn", 409);
  const requestId = meal.approvalRequestId;
  await db.$transaction((tx) => cancelApproval(tx, { requestId, session, reason: parsed.data.reason }));
  const updated = await db.canteenMeal.findUniqueOrThrow({ where: { id }, include: { location: { select: { id: true, name: true } } } });
  return Response.json({ meal: serializeMeal(updated) });
});
