import { z } from "zod";
import type { Form16, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { approvalHistory, approvalPeople, startApproval } from "@/lib/approvals";
import { notifyEmployee, personName } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { FORM16_ENTITY, FORM16_LINK, FORM16_MODULE, PART_B_LABEL, releaseBlockers } from "@/lib/handlers/form16";
import { maskPan } from "../../_shared";

/**
 * One Form 16.
 *
 *   GET: HR (tax.certificates.manage, in scope) sees any status; the employee
 *   sees their own only once RELEASED. Part A is served by the documents API
 *   (/api/documents?id=…), which limits employees to their own files and
 *   hides a Part A from its employee until the Form 16 is RELEASED
 *   (src/lib/form16-visibility.ts).
 *   PATCH (HR):
 *     attach-part-a { documentId, certificateNo }: a PDF already uploaded to
 *       the employee's documents (the TRACES certificate).
 *     request-release: needs Part A, certificate number and Part B; opens a
 *       FORM16_RELEASE approval (src/lib/handlers/form16.ts releases it).
 *     withdraw { reason }: RELEASED -> WITHDRAWN, the employee is told.
 */

type Ctx = { params: Promise<{ id: string }> };
const TX = { maxWait: 10_000, timeout: 30_000 } as const;

type Session = Awaited<ReturnType<typeof requireAuth>>;

async function manageable(session: Session, form: Pick<Form16, "employeeId">) {
  const scope = await requirePermission(session, "tax.certificates.manage", "PLANT");
  const visible = await db.employee.count({ where: allOf({ companyId: session.companyId, id: form.employeeId }, await scopedEmployeeWhere(session, scope)) });
  if (!visible) throw new ApiError(404, "Form 16 not found");
}

async function lockForm(tx: Prisma.TransactionClient, companyId: string, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Form16" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Form 16 not found");
  return tx.form16.findUniqueOrThrow({ where: { id }, include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } } });
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const form = await db.form16.findFirst({
    where: { id, companyId: session.companyId },
    include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, panNumber: true } } },
  });
  if (!form) return jsonError("Form 16 not found", 404);
  const own = !!session.employeeId && form.employeeId === session.employeeId;
  const canManage = (await permissionScope(session, "tax.certificates.manage")) !== "NONE";
  let manager = false;
  if (canManage && !own) { await manageable(session, form); manager = true; }
  if (!manager && !(own && form.status === "RELEASED")) return jsonError("Form 16 not found", 404);

  const partA = form.partADocumentId
    ? await db.document.findFirst({ where: { id: form.partADocumentId, companyId: session.companyId, ownerKind: "EMPLOYEE", employeeId: form.employeeId }, select: { id: true, category: true, mime: true, uploadedAt: true } })
    : null;
  const history = manager ? await approvalHistory(session.companyId, FORM16_ENTITY, form.id) : [];
  const people = manager ? await approvalPeople(session.companyId, [form.releasedById, ...history.flatMap((h) => [h.requesterUserId, ...h.actions.map((a) => a.actorUserId)])]) : {};
  return Response.json({
    form16: {
      id: form.id, fy: form.fy, status: form.status, certificateNo: form.certificateNo,
      partAUploadedAt: form.partAUploadedAt, partBGeneratedAt: form.partBGeneratedAt, releasedAt: form.releasedAt,
      releasedBy: form.releasedById ? people[form.releasedById]?.name ?? null : null,
      approvalRequestId: form.approvalRequestId,
      blockers: releaseBlockers(form),
    },
    employee: { id: form.employee.id, employeeCode: form.employee.employeeCode, name: personName(form.employee), pan: manager ? maskPan(form.employee.panNumber) : form.employee.panNumber },
    partA: partA ? { ...partA, url: `/api/documents?id=${encodeURIComponent(partA.id)}` } : null,
    partB: form.partBJson,
    partBLabel: PART_B_LABEL,
    approvals: history.map((h) => ({ id: h.id, status: h.status, createdAt: h.createdAt, decidedAt: h.decidedAt, requestedBy: h.requesterUserId ? people[h.requesterUserId]?.name ?? null : null, actions: h.actions.map((a) => ({ decision: a.decision, comment: a.comment, createdAt: a.createdAt, by: people[a.actorUserId]?.name ?? null })) })),
    viewer: { manager, own },
  }, { headers: { "Cache-Control": "private, no-store" } });
});

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("attach-part-a"),
    documentId: z.string().trim().min(1, "Upload the TRACES Part A PDF first"),
    certificateNo: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{4,20}$/, "Enter the certificate number printed on the TRACES Part A (letters and digits)"),
  }),
  z.object({ action: z.literal("request-release") }),
  z.object({ action: z.literal("withdraw"), reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }),
]);

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.path[0] === "action" ? "Unknown action" : parsed.error.issues[0]?.message ?? "Invalid request");
  const d = parsed.data;
  const first = await db.form16.findFirst({ where: { id, companyId: session.companyId }, select: { employeeId: true } });
  if (!first) return jsonError("Form 16 not found", 404);
  await manageable(session, first);

  const result = await db.$transaction(async (tx) => {
    const before = await lockForm(tx, session.companyId, id);
    const audit = (action: string, extra: Record<string, unknown>) =>
      writeAudit({ companyId: session.companyId, userId: session.sub, action, entity: FORM16_ENTITY, entityId: before.id, meta: { fy: before.fy, employeeId: before.employeeId, oldStatus: before.status, ...extra } }, tx);

    switch (d.action) {
      case "attach-part-a": {
        if (before.status === "RELEASED") throw new ApiError(409, "This Form 16 is released: withdraw it before replacing Part A");
        if (before.approvalRequestId) throw new ApiError(409, "Release approval is in progress: cancel it before replacing Part A");
        const doc = await tx.document.findFirst({ where: { id: d.documentId, companyId: session.companyId, ownerKind: "EMPLOYEE", employeeId: before.employeeId, employee: { companyId: session.companyId }, encrypted: { not: null } }, select: { id: true, mime: true } });
        if (!doc) throw new ApiError(400, "That document was not found among this employee's documents");
        if (doc.mime !== "application/pdf") throw new ApiError(400, "Part A must be the PDF downloaded from TRACES");
        const after = await tx.form16.update({
          where: { id: before.id },
          data: { partADocumentId: doc.id, partAUploadedAt: new Date(), certificateNo: d.certificateNo, status: "DRAFT", ...(before.status === "WITHDRAWN" ? { releasedAt: null, releasedById: null } : {}) },
        });
        await audit("FORM16_PART_A_ATTACHED", { documentId: doc.id, previousDocumentId: before.partADocumentId, certificateNo: d.certificateNo, previousCertificateNo: before.certificateNo });
        return after;
      }
      case "request-release": {
        if (before.status !== "DRAFT") throw new ApiError(409, `Only a draft Form 16 can be sent for release; this one is ${before.status.toLowerCase()}`);
        if (before.approvalRequestId) throw new ApiError(409, "Release approval is already in progress");
        const missing = releaseBlockers(before);
        if (missing.length) throw new ApiError(409, `Before release: ${missing.join(", ")}`);
        const approval = await startApproval(tx, {
          companyId: session.companyId, module: FORM16_MODULE, entityType: FORM16_ENTITY, entityId: before.id,
          title: `Release Form 16 for FY ${before.fy}: ${personName(before.employee)} (${before.employee.employeeCode})`,
          requesterUserId: session.sub, subjectEmployeeId: before.employeeId,
        });
        const after = await tx.form16.update({ where: { id: before.id }, data: { approvalRequestId: approval.id } });
        await audit("FORM16_RELEASE_REQUESTED", { approvalRequestId: approval.id });
        return after;
      }
      case "withdraw": {
        if (before.status !== "RELEASED") throw new ApiError(409, `Only a released Form 16 can be withdrawn; this one is ${before.status.toLowerCase()}`);
        const after = await tx.form16.update({ where: { id: before.id }, data: { status: "WITHDRAWN", approvalRequestId: null } });
        await audit("FORM16_WITHDRAWN", { reason: d.reason });
        await notifyEmployee(tx, session.companyId, before.employeeId, { title: `Your Form 16 for FY ${before.fy} was withdrawn for correction`, body: d.reason, link: FORM16_LINK, type: "PAYROLL" });
        return after;
      }
    }
  }, TX);
  return Response.json({ form16: { id: result.id, status: result.status, approvalRequestId: result.approvalRequestId, certificateNo: result.certificateNo, blockers: releaseBlockers(result) } });
});
