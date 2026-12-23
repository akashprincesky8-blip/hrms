import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { DEFAULT_LETTER_TEMPLATES, DISCIPLINARY_LETTER_KINDS, LETTER_KINDS, isLetterKind, variablesFor } from "@/lib/letters";
import { createTemplateSchema, presentTemplate, unknownPlaceholders } from "./_lib";

/**
 * Letter templates (letters.manage). The response also documents, per kind,
 * the {{placeholders}} a template may use and the built-in wording used when
 * a kind has no active template. Filters: kind, active=1|0.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || "";
  const active = url.searchParams.get("active");
  if (kind && !isLetterKind(kind)) return jsonError(`kind must be one of ${LETTER_KINDS.join(", ")}`);
  const rows = await db.letterTemplate.findMany({
    where: { companyId: session.companyId, ...(kind ? { kind } : {}), ...(active === "1" ? { isActive: true } : active === "0" ? { isActive: false } : {}) },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
  return Response.json({
    templates: rows.map(presentTemplate),
    kinds: LETTER_KINDS.map((value) => ({ value, label: value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " "), disciplinary: (DISCIPLINARY_LETTER_KINDS as readonly string[]).includes(value) })),
    variables: Object.fromEntries(LETTER_KINDS.map((k) => [k, variablesFor(k)])),
    defaults: DEFAULT_LETTER_TEMPLATES,
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const parsed = createTemplateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the template"));
  const d = parsed.data;
  const template = await db.letterTemplate.create({ data: { companyId: session.companyId, kind: d.kind, name: d.name, subject: d.subject, body: d.body, isActive: d.isActive, createdById: session.sub } });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LETTER_TEMPLATE_CREATED", entity: "LetterTemplate", entityId: template.id, meta: { kind: d.kind, name: d.name } });
  return Response.json({ template: presentTemplate(template), warnings: unknownPlaceholders(d.kind, d.subject, d.body) }, { status: 201 });
});
