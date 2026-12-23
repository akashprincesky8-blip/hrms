import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { skillCreateSchema } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = skillCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the skill details"));
  const existing = await db.skill.findFirst({ where: { id, companyId: session.companyId } });
  if (!existing) return jsonError("Skill not found", 404);
  const skill = await db.$transaction(async (tx) => {
    const updated = await tx.skill.update({ where: { id }, data: parsed.data });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SKILL_UPDATED", entity: "Skill", entityId: id, meta: { before: { name: existing.name, category: existing.category, targetLevel: existing.targetLevel }, after: parsed.data } }, tx);
    return updated;
  });
  return Response.json({ skill });
});

/** Delete a skill (and its employee levels). Refused while a programme trains it. */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const { id } = await ctx.params;
  const existing = await db.skill.findFirst({ where: { id, companyId: session.companyId }, select: { id: true, name: true } });
  if (!existing) return jsonError("Skill not found", 404);
  if (await db.trainingProgram.count({ where: { companyId: session.companyId, skillId: id } })) return jsonError("A training programme trains this skill; change the programme first", 409);
  await db.$transaction(async (tx) => {
    const levels = await tx.employeeSkill.count({ where: { skillId: id } });
    await tx.skill.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SKILL_DELETED", entity: "Skill", entityId: id, meta: { name: existing.name, levels } }, tx);
  });
  return Response.json({ ok: true });
});
