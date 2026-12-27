import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { lockKey } from "@/lib/db-lock";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { personName } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { TAX_RUN_STATUSES, fyRange } from "@/lib/income-tax";
import { FORM16_ENTITY, buildPartB, releaseBlockers } from "@/lib/handlers/form16";
import { fyEnded, maskPan, resolveFy } from "../_shared";

/**
 * Form 16 list and Part B generation.
 *
 *   GET (tax.certificates.manage): Form 16s of the year for employees in
 *   scope, plus employees with payroll that year and no Form 16 yet.
 *   GET ?view=mine (everyone, and the default without the permission): the
 *   caller's own RELEASED Form 16s only.
 *   POST { action: "generate", fy, employeeIds }: (re)generates Part B for
 *   ended years. A released Form 16 must be withdrawn first; one waiting for
 *   approval cannot change.
 */

const TX = { maxWait: 10_000, timeout: 30_000 } as const;

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const scope = await permissionScope(session, "tax.certificates.manage");

  if (scope === "NONE" || url.searchParams.get("view") === "mine") {
    const own = session.employeeId
      ? await db.form16.findMany({ where: { companyId: session.companyId, employeeId: session.employeeId, status: "RELEASED" }, orderBy: { fy: "desc" }, select: { id: true, fy: true, status: true, certificateNo: true, releasedAt: true, partADocumentId: true } })
      : [];
    return Response.json({ view: "mine", forms: own.map((f) => ({ ...f, partADocumentId: undefined, hasPartA: !!f.partADocumentId })), canManage: scope !== "NONE" });
  }

  const { fy, today, current } = await resolveFy(db, session.companyId, url.searchParams.get("fy"));
  const { startMonth, endMonth } = fyRange(fy);
  const employeeWhere = allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope));
  const forms = await db.form16.findMany({
    where: { companyId: session.companyId, fy, employee: employeeWhere },
    include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, panNumber: true } } },
    orderBy: { employee: { employeeCode: "asc" } },
    take: 5000,
  });
  const approvals = forms.some((f) => f.approvalRequestId)
    ? await db.approvalRequest.findMany({ where: { companyId: session.companyId, id: { in: forms.map((f) => f.approvalRequestId).filter((v): v is string => !!v) } }, select: { id: true, status: true } })
    : [];
  const candidates = await db.employee.findMany({
    where: allOf(employeeWhere, {
      form16s: { none: { fy } },
      payslips: { some: { payrollRun: { companyId: session.companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth } } } },
    }),
    select: { id: true, employeeCode: true, firstName: true, lastName: true, panNumber: true },
    orderBy: { employeeCode: "asc" },
    take: 5000,
  });
  return Response.json({
    view: "manage", fy, current, yearEnded: fyEnded(fy, today), canManage: true,
    forms: forms.map((f) => ({
      id: f.id, fy: f.fy, status: f.status, certificateNo: f.certificateNo, hasPartA: !!f.partADocumentId, partAUploadedAt: f.partAUploadedAt,
      partBGeneratedAt: f.partBGeneratedAt, releasedAt: f.releasedAt,
      approval: f.approvalRequestId ? approvals.find((a) => a.id === f.approvalRequestId) ?? null : null,
      blockers: releaseBlockers(f),
      employee: { id: f.employee.id, employeeCode: f.employee.employeeCode, name: personName(f.employee), pan: maskPan(f.employee.panNumber) },
    })),
    candidates: candidates.map((e) => ({ id: e.id, employeeCode: e.employeeCode, name: personName(e), pan: maskPan(e.panNumber) })),
  });
});

const generateSchema = z.object({
  action: z.literal("generate", { error: 'Unknown action: send action "generate" to prepare Form 16 Part B' }),
  fy: z.string({ error: "Choose the financial year, for example 2026-27" }),
  employeeIds: z.array(z.string().min(1), { error: "Choose at least one employee" }).min(1, "Choose at least one employee").max(200, "Generate at most 200 at a time"),
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "tax.certificates.manage", "PLANT");
  const parsed = generateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(issue?.path.length ? issue.message : 'Send action "generate" with the financial year (fy) and the employees (employeeIds) to prepare');
  }
  const { fy, today } = await resolveFy(db, session.companyId, parsed.data.fy);
  if (!fyEnded(fy, today)) return jsonError(`FY ${fy} has not ended yet; Form 16 can be prepared from 1 April ${Number(fy.slice(0, 4)) + 1}`, 409);
  const ids = [...new Set(parsed.data.employeeIds)];
  const visible = await db.employee.findMany({ where: allOf({ companyId: session.companyId, id: { in: ids } }, await scopedEmployeeWhere(session, scope)), select: { id: true } });
  const allowed = new Set(visible.map((e) => e.id));

  const results: { employeeId: string; ok: boolean; id?: string; error?: string }[] = [];
  for (const employeeId of ids) {
    if (!allowed.has(employeeId)) { results.push({ employeeId, ok: false, error: "Employee not found" }); continue; }
    try {
      const form = await db.$transaction(async (tx) => {
        await lockKey(tx, `form16:${employeeId}:${fy}`);
        const before = await tx.form16.findUnique({ where: { employeeId_fy: { employeeId, fy } } });
        if (before?.status === "RELEASED") throw new ApiError(409, "Already released: withdraw it before preparing Part B again");
        if (before?.approvalRequestId) throw new ApiError(409, "Release approval is in progress: cancel it before preparing Part B again");
        const partB = await buildPartB(tx, session.companyId, employeeId, fy);
        const data = { partBJson: partB as unknown as Prisma.InputJsonObject, partBGeneratedAt: new Date(), status: "DRAFT" as const };
        const after = before
          ? await tx.form16.update({ where: { id: before.id }, data })
          : await tx.form16.create({ data: { ...data, companyId: session.companyId, employeeId, fy } });
        await writeAudit({
          companyId: session.companyId, userId: session.sub, action: "FORM16_PART_B_GENERATED", entity: FORM16_ENTITY, entityId: after.id,
          meta: { fy, employeeId, previousStatus: before?.status ?? null, regime: partB.regime, taxableIncome: partB.taxableIncome, tax: partB.tax.total, tds: partB.tdsDeducted.total, rules: partB.rulesSource },
        }, tx);
        return after;
      }, TX);
      results.push({ employeeId, ok: true, id: form.id });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ employeeId, ok: false, error: error.message });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  const none = failed === results.length;
  return Response.json({ results, generated: results.length - failed, failed, ...(none ? { error: results.length === 1 ? results[0].error : `None generated. First problem: ${results[0].error}` } : {}) }, { status: none ? 409 : 200 });
});
