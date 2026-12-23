import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { isLetterKind } from "@/lib/letters";
import { presentTemplate, unknownPlaceholders, updateTemplateSchema } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };

async function find(companyId: string, id: string) {
  return db.letterTemplate.findFirst({ where: { id, companyId } });
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const { id } = await ctx.params;
  const template = await find(session.companyId, id);
  if (!template) return jsonError("Template not found", 404);
  const issued = await db.issuedLetter.count({ where: { companyId: session.companyId, templateId: template.id } });
  return Response.json({ template: presentTemplate(template), issuedCount: issued });
});

/**
 * Edit a template. Changing the subject or body of an ACTIVE template bumps
 * its version (letters already issued keep their own rendered copy). The
 * kind cannot change: create a new template instead.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const { id } = await ctx.params;
  const body = await req.json().catch(() => null);
  if (body && typeof body === "object" && "kind" in body) return jsonError("A template's kind cannot change; create a new template instead");
  const parsed = updateTemplateSchema.safeParse(body);
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the template"));
  const d = parsed.data;
  const updated = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "LetterTemplate" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
    if (!rows.length) return null;
    const current = await tx.letterTemplate.findUniqueOrThrow({ where: { id } });
    const contentChanged = (d.subject !== undefined && d.subject !== current.subject) || (d.body !== undefined && d.body !== current.body);
    const bump = contentChanged && current.isActive;
    const template = await tx.letterTemplate.update({ where: { id }, data: { ...d, ...(bump ? { version: { increment: 1 } } : {}) } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LETTER_TEMPLATE_UPDATED", entity: "LetterTemplate", entityId: id, meta: { fields: Object.keys(d), version: template.version, bumped: bump } }, tx);
    return template;
  });
  if (!updated) return jsonError("Template not found", 404);
  const warnings = isLetterKind(updated.kind) ? unknownPlaceholders(updated.kind, updated.subject, updated.body) : [];
  return Response.json({ template: presentTemplate(updated), warnings });
});

/** Delete a template never used; one already used for letters is deactivated instead (the issued letters keep its id). */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const { id } = await ctx.params;
  const template = await find(session.companyId, id);
  if (!template) return jsonError("Template not found", 404);
  const used = await db.issuedLetter.count({ where: { companyId: session.companyId, templateId: id } });
  if (used) await db.letterTemplate.update({ where: { id }, data: { isActive: false } });
  else await db.letterTemplate.delete({ where: { id } });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: used ? "LETTER_TEMPLATE_DEACTIVATED" : "LETTER_TEMPLATE_DELETED", entity: "LetterTemplate", entityId: id, meta: { kind: template.kind, name: template.name } });
  return Response.json({ deleted: !used, deactivated: !!used });
});
