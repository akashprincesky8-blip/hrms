import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { MAX_SKILL_LEVEL, MIN_SKILL_LEVEL } from "@/lib/training";
import { access, inScope } from "../../_lib";

const putSchema = z.object({
  employeeId: z.string().trim().min(1).max(64),
  skillId: z.string().trim().min(1).max(64),
  level: z.number().int().min(MIN_SKILL_LEVEL).max(MAX_SKILL_LEVEL),
  certifiedAt: dateOnlySchema.nullable().optional(),
  expiryAt: dateOnlySchema.nullable().optional(),
});
const deleteSchema = putSchema.pick({ employeeId: true, skillId: true });

async function check(session: Awaited<ReturnType<typeof requireAuth>>, employeeId: string, skillId: string) {
  const { employees } = await access(session, "training.manage", "PLANT");
  if (!(await inScope(employeeId, employees))) return jsonError("Employee not found", 404);
  if (employeeId === session.employeeId) return jsonError("You cannot rate your own skills", 403);
  if (!(await db.skill.findFirst({ where: { id: skillId, companyId: session.companyId }, select: { id: true } }))) return jsonError("Skill not found", 404);
  return null;
}

/** Set an employee's level for a skill (training.manage). */
export const PUT = handle(async (req) => {
  const session = await requireAuth();
  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the skill level"));
  const d = parsed.data;
  const refused = await check(session, d.employeeId, d.skillId);
  if (refused) return refused;
  if (d.certifiedAt && d.expiryAt && d.expiryAt < d.certifiedAt) return jsonError("Expiry cannot be before certification");
  const dates = {
    ...(d.certifiedAt !== undefined ? { certifiedAt: d.certifiedAt ? parseDateOnly(d.certifiedAt) : null } : {}),
    ...(d.expiryAt !== undefined ? { expiryAt: d.expiryAt ? parseDateOnly(d.expiryAt) : null } : {}),
  };
  const row = await db.$transaction(async (tx) => {
    const before = await tx.employeeSkill.findUnique({ where: { employeeId_skillId: { employeeId: d.employeeId, skillId: d.skillId } } });
    const saved = await tx.employeeSkill.upsert({
      where: { employeeId_skillId: { employeeId: d.employeeId, skillId: d.skillId } },
      create: { employeeId: d.employeeId, skillId: d.skillId, level: d.level, ...dates },
      update: { level: d.level, ...dates },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_SKILL_SET", entity: "EmployeeSkill", entityId: saved.id, meta: { ...d, from: before?.level ?? null, to: d.level } }, tx);
    return saved;
  });
  return Response.json({ level: row });
});

export const DELETE = handle(async (req) => {
  const session = await requireAuth();
  const parsed = deleteSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose the employee and skill"));
  const d = parsed.data;
  const refused = await check(session, d.employeeId, d.skillId);
  if (refused) return refused;
  await db.$transaction(async (tx) => {
    const removed = await tx.employeeSkill.deleteMany({ where: { employeeId: d.employeeId, skillId: d.skillId } });
    if (removed.count) await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_SKILL_REMOVED", entity: "EmployeeSkill", meta: d }, tx);
  });
  return Response.json({ ok: true });
});
