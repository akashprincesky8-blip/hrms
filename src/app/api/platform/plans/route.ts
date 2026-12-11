import { platformPlanSchema } from "@/lib/platform-validation";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { requirePlatformAdmin } from "@/lib/platform-auth";

export const GET = handle(async () => { await requirePlatformAdmin(); return Response.json({ plans: await db.platformPlan.findMany({ orderBy: { name: "asc" } }) }); });
export const POST = handle(async req => {
  const actor = await requirePlatformAdmin(), parsed = platformPlanSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter valid plan details");
  const plan = await db.$transaction(async tx => {
    const value = await tx.platformPlan.create({ data: parsed.data });
    await tx.platformAuditLog.create({ data: { adminId: actor.id, action: "PLAN_CREATED", details: { planId: value.id, name: value.name } } });
    return value;
  });
  return Response.json({ plan }, { status: 201 });
});
