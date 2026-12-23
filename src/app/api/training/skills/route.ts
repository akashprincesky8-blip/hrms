import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { SKILL_CATEGORIES } from "@/lib/training";
import { optionalAccess, skillCreateSchema } from "../_lib";

/** Skill master (everyone with training.view may read it). */
export const GET = handle(async () => {
  const session = await requireAuth();
  const manage = await optionalAccess(session, "training.manage");
  if (!manage) await requirePermission(session, "training.view", "OWN");
  const skills = await db.skill.findMany({ where: { companyId: session.companyId }, orderBy: [{ category: "asc" }, { name: "asc" }], include: { _count: { select: { employeeSkills: true } } } });
  const programs = await db.trainingProgram.findMany({ where: { companyId: session.companyId, skillId: { in: skills.map((s) => s.id) } }, select: { id: true, title: true, skillId: true } });
  return Response.json({
    skills: skills.map(({ _count, ...s }) => ({ ...s, holders: _count.employeeSkills, programs: programs.filter((p) => p.skillId === s.id).map((p) => ({ id: p.id, title: p.title })) })),
    categories: SKILL_CATEGORIES,
    viewer: { canManage: !!manage, canEditMaster: manage?.scope === "COMPANY" },
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const parsed = skillCreateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the skill details"));
  const skill = await db.$transaction(async (tx) => {
    const created = await tx.skill.create({ data: { companyId: session.companyId, ...parsed.data } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SKILL_CREATED", entity: "Skill", entityId: created.id, meta: parsed.data }, tx);
    return created;
  });
  return Response.json({ skill }, { status: 201 });
});
