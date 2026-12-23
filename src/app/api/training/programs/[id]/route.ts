import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { checkProgramRefs, programFields, serializeProgram } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.object(programFields).partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");

/**
 * Edit a programme. Changing validityMonths affects certificates issued from
 * now on; certificates already issued keep the expiry they were issued with.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the programme details"));
  const d = parsed.data;
  const existing = await db.trainingProgram.findFirst({ where: { id, companyId: session.companyId } });
  if (!existing) return jsonError("Programme not found", 404);
  const refError = await checkProgramRefs(session.companyId, d);
  if (refError) return jsonError(refError, 404);
  const program = await db.$transaction(async (tx) => {
    const updated = await tx.trainingProgram.update({ where: { id }, data: d });
    const changed = Object.fromEntries(Object.entries(d).filter(([k, v]) => existing[k as keyof typeof existing] !== v));
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_PROGRAM_UPDATED", entity: "TrainingProgram", entityId: id, meta: { changed } }, tx);
    return updated;
  });
  return Response.json({ program: serializeProgram(program) });
});

/** Delete a programme nobody was ever assigned or certified in; otherwise deactivate it instead. */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const { id } = await ctx.params;
  const existing = await db.trainingProgram.findFirst({ where: { id, companyId: session.companyId }, select: { id: true, title: true } });
  if (!existing) return jsonError("Programme not found", 404);
  const [assignments, certificates, sessions] = await Promise.all([
    db.trainingAssignment.count({ where: { programId: id } }),
    db.trainingCertificate.count({ where: { programId: id, companyId: session.companyId } }),
    db.trainingSession.count({ where: { programId: id, companyId: session.companyId } }),
  ]);
  if (assignments || certificates || sessions) return jsonError("This programme has assignments, sessions or certificates; deactivate it instead", 409);
  await db.$transaction(async (tx) => {
    await tx.trainingProgram.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_PROGRAM_DELETED", entity: "TrainingProgram", entityId: id, meta: { title: existing.title } }, tx);
  });
  return Response.json({ ok: true });
});
