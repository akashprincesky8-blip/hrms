import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { requirePlatformAdmin } from "@/lib/platform-auth";
import { platformPlanSchema } from "@/lib/platform-validation";
type Ctx = { params: Promise<{ id: string }> };
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const actor = await requirePlatformAdmin(), { id } = await ctx.params;
  const parsed = platformPlanSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter valid plan details");
  const plan = await db.$transaction(async tx => {
    const value = await tx.platformPlan.update({ where: { id }, data: parsed.data });
    await tx.platformAuditLog.create({ data: { adminId: actor.id, action: "PLAN_UPDATED", details: { planId: value.id, name: value.name } } });
    return value;
  });
  return Response.json({ plan });
});
