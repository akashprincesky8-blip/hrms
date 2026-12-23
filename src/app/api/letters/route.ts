import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { companyToday } from "@/lib/approvals";
import { notifyEmployee } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { plantEmployeeFilter } from "@/lib/plant-scope";
import { DISCIPLINARY_LETTER_KINDS, LETTER_KINDS, employeeLetterVars, issueLetter, isLetterKind } from "@/lib/letters";
import { letterSelect, presentLetter, visibleLettersWhere } from "./_lib";

/** Issued letters the viewer may see (see ./_lib.ts). Filters: kind, employeeId, mine=1, q (ref or subject). */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || "";
  const employeeId = url.searchParams.get("employeeId") || "";
  const mine = url.searchParams.get("mine") === "1";
  const q = url.searchParams.get("q")?.trim() || "";
  if (kind && !isLetterKind(kind)) return jsonError(`kind must be one of ${LETTER_KINDS.join(", ")}`);
  if (mine && !session.employeeId) return Response.json({ letters: [], viewer: { canManage: false } });
  const rows = await db.issuedLetter.findMany({
    where: {
      AND: [
        await visibleLettersWhere(session),
        kind ? { kind } : {},
        mine ? { employeeId: session.employeeId } : employeeId ? { employeeId } : {},
        q ? { OR: [{ refNo: { contains: q, mode: "insensitive" } }, { subject: { contains: q, mode: "insensitive" } }] } : {},
      ],
    },
    select: letterSelect, orderBy: [{ issuedOn: "desc" }, { createdAt: "desc" }], take: 500,
  });
  const canManage = (await permissionScope(session, "letters.manage")) !== "NONE";
  return Response.json({ letters: rows.map((row) => presentLetter(row, { withBody: false })), viewer: { canManage, employeeId: session.employeeId ?? null } });
});

const issueSchema = z.object({
  kind: z.enum(LETTER_KINDS),
  templateId: z.string().trim().min(1).max(64).optional(),
  subject: z.string().trim().min(1).max(300).optional(),
  body: z.string().trim().min(1).max(20000).optional(),
  employeeId: z.string().trim().min(1).max(64).optional(),
  recipient: z.string().trim().min(1).max(200).optional(),
  vars: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]*$/), z.union([z.string().max(4000), z.number()])).default({}),
});

/**
 * Issue a free-standing letter (letters.manage): relieving, experience,
 * confirmation... Disciplinary kinds are issued only from a case.
 * Employee and company placeholders are filled automatically; any other
 * placeholder must come in `vars` (strict: an incomplete letter is refused).
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "letters.manage", "COMPANY");
  const parsed = issueSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the letter details"));
  const d = parsed.data;
  if ((DISCIPLINARY_LETTER_KINDS as readonly string[]).includes(d.kind)) return jsonError("Disciplinary letters are issued from the disciplinary case", 400);
  if (!d.templateId && (!d.subject || !d.body)) return jsonError("Choose a letter template or write the subject and body");
  if (!d.employeeId && !d.recipient) return jsonError("Choose an employee or enter the recipient");
  if (d.employeeId) {
    const employee = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await plantEmployeeFilter(session)] }, select: { id: true } });
    if (!employee) return jsonError("Employee not found", 404);
  }
  const letter = await db.$transaction(async (tx) => {
    const issuedOn = await companyToday(tx, session.companyId);
    const auto = await employeeLetterVars(tx, session.companyId, d.employeeId);
    const issued = await issueLetter(tx, {
      companyId: session.companyId, kind: d.kind, issuedById: session.sub,
      ...(d.templateId ? { templateId: d.templateId } : { subject: d.subject, body: d.body }),
      vars: { ...auto, ...d.vars }, employeeId: d.employeeId ?? null, recipient: d.recipient ?? null, issuedOn,
    });
    if (d.employeeId) await notifyEmployee(tx, session.companyId, d.employeeId, { type: "INFO", title: `Letter issued: ${issued.refNo}`, link: `/letters/${issued.id}` });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LETTER_ISSUED", entity: "IssuedLetter", entityId: issued.id, meta: { kind: d.kind, refNo: issued.refNo, employeeId: d.employeeId ?? null, templateId: d.templateId ?? null } }, tx);
    return issued;
  });
  return Response.json({ letter: { id: letter.id, refNo: letter.refNo, kind: letter.kind } }, { status: 201 });
});
