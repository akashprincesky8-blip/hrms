import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { plantEmployeeFilter } from "@/lib/plant-scope";
import { LETTER_KINDS, SAMPLE_LETTER_VARS, employeeLetterVars, missingVars, placeholdersOf, renderTemplate, type LetterVars } from "@/lib/letters";
import { unknownPlaceholders } from "../_lib";

const previewSchema = z.object({
  kind: z.enum(LETTER_KINDS).optional(),
  templateId: z.string().trim().min(1).max(64).optional(),
  subject: z.string().max(300).optional(),
  body: z.string().max(20000).optional(),
  employeeId: z.string().trim().min(1).max(64).optional(),
  vars: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]*$/), z.union([z.string().max(4000), z.number()])).default({}),
});

/**
 * Render a saved template or unsaved text without issuing anything
 * (non-strict). Values: the given `vars`, then the chosen employee's real
 * values, then sample values. `missing` lists placeholders that only a
 * sample filled (they would need a real value at issue time); `unknown`
 * lists placeholders the kind does not document.
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const parsed = previewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the preview request"));
  const d = parsed.data;
  let kind = d.kind;
  let subject = d.subject ?? "";
  let body = d.body ?? "";
  if (d.templateId) {
    const template = await db.letterTemplate.findFirst({ where: { id: d.templateId, companyId: session.companyId } });
    if (!template) return jsonError("Template not found", 404);
    kind = template.kind as typeof kind;
    subject = d.subject ?? template.subject;
    body = d.body ?? template.body;
  }
  if (!kind) return jsonError("Choose the letter kind");
  if (!subject.trim() && !body.trim()) return jsonError("Write the subject or body to preview");

  let real: LetterVars = {};
  if (d.employeeId) {
    const employee = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await plantEmployeeFilter(session)] }, select: { id: true } });
    if (!employee) return jsonError("Employee not found", 404);
    real = await employeeLetterVars(db, session.companyId, employee.id);
  } else {
    real = await employeeLetterVars(db, session.companyId, null);
  }
  const given: LetterVars = { ...real, ...d.vars };
  const vars: LetterVars = { ...SAMPLE_LETTER_VARS, refNo: `${kind}/2026/0001`, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== "" && value != null)) };
  const text = `${subject}\n${body}`;
  return Response.json({
    subject: renderTemplate(subject, vars, { strict: false }),
    body: renderTemplate(body, vars, { strict: false }),
    placeholders: placeholdersOf(text),
    missing: missingVars(text, { ...given, refNo: "x", date: "x" }),
    unknown: unknownPlaceholders(kind, subject, body),
  });
});
