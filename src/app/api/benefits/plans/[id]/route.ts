import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { BILLABLE_STATUSES } from "@/lib/benefits";
import { addCalendarDays, parseDateOnly } from "@/lib/utils";
import { planPatchSchema, serializePlan } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };
type Tx = Prisma.TransactionClient;

async function lockPlan(tx: Tx, id: string, companyId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "BenefitPlan" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Benefit plan not found");
  return tx.benefitPlan.findUniqueOrThrow({ where: { id } });
}

const day = (value: string | null | undefined) => (value ? parseDateOnly(value) : null);
const sameDay = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * Edit a plan (benefits.manage). Premium edits apply to new enrolments only:
 * existing ones keep the premium they were approved at. Moving the cover
 * dates of a plan with billed enrolments is refused across months whose
 * payroll is processing or done, because it changes those months' premiums.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "benefits.manage", "COMPANY");
  const { id } = await ctx.params;
  const parsed = planPatchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the plan details"));
  const d = parsed.data;
  if (!Object.keys(d).length) return jsonError("Nothing to change");

  const plan = await db.$transaction(async (tx) => {
    const before = await lockPlan(tx, id, session.companyId);
    const coverFrom = d.coverFrom !== undefined ? day(d.coverFrom)! : before.coverFrom;
    const coverTo = d.coverTo !== undefined ? day(d.coverTo) : before.coverTo;
    if (coverTo && coverTo < coverFrom) throw new ApiError(400, "Cover end date cannot be before the start date");

    const billed = await tx.benefitEnrolment.count({ where: { planId: id, status: { in: [...BILLABLE_STATUSES] } } });
    if (billed) {
      if (!sameDay(coverFrom, before.coverFrom)) {
        const [lo, hi] = coverFrom < before.coverFrom ? [coverFrom, before.coverFrom] : [before.coverFrom, coverFrom];
        await assertPayrollOpen(tx, session.companyId, lo, addCalendarDays(hi, -1), "Moving the plan's cover start");
      }
      if (!sameDay(coverTo, before.coverTo)) {
        const lo = !coverTo ? before.coverTo! : !before.coverTo ? coverTo : coverTo < before.coverTo ? coverTo : before.coverTo;
        const hi = !coverTo || !before.coverTo ? null : coverTo < before.coverTo ? before.coverTo : coverTo;
        await assertPayrollOpen(tx, session.companyId, addCalendarDays(lo, 1), hi, "Moving the plan's cover end");
      }
    }

    const data: Prisma.BenefitPlanUpdateInput = {
      ...(d.name !== undefined ? { name: d.name } : {}),
      ...(d.kind !== undefined ? { kind: d.kind } : {}),
      ...(d.provider !== undefined ? { provider: d.provider } : {}),
      ...(d.policyNumber !== undefined ? { policyNumber: d.policyNumber } : {}),
      ...(d.sumInsured !== undefined ? { sumInsured: d.sumInsured } : {}),
      ...(d.employeeMonthly !== undefined ? { employeeMonthly: d.employeeMonthly } : {}),
      ...(d.employerMonthly !== undefined ? { employerMonthly: d.employerMonthly } : {}),
      ...(d.coverFrom !== undefined ? { coverFrom } : {}),
      ...(d.coverTo !== undefined ? { coverTo } : {}),
      ...(d.deductViaPayroll !== undefined ? { deductViaPayroll: d.deductViaPayroll } : {}),
      ...(d.maxDependants !== undefined ? { maxDependants: d.maxDependants } : {}),
      ...(d.notes !== undefined ? { notes: d.notes } : {}),
      ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
    };
    const updated = await tx.benefitPlan.update({ where: { id }, data });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "BENEFIT_PLAN_UPDATED", entity: "BenefitPlan", entityId: id,
      meta: { changed: Object.keys(data) },
    }, tx);
    return updated;
  });
  return Response.json({ plan: serializePlan(plan, true) });
});

/** Delete a plan nobody ever enrolled in; a plan with enrolments is deactivated instead (closed to new enrolments). */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "benefits.manage", "COMPANY");
  const { id } = await ctx.params;
  const result = await db.$transaction(async (tx) => {
    const plan = await lockPlan(tx, id, session.companyId);
    const enrolments = await tx.benefitEnrolment.count({ where: { planId: id } });
    if (enrolments) {
      await tx.benefitPlan.update({ where: { id }, data: { isActive: false } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "BENEFIT_PLAN_DEACTIVATED", entity: "BenefitPlan", entityId: id, meta: { name: plan.name, enrolments } }, tx);
      return { deleted: false, deactivated: true };
    }
    await tx.benefitPlan.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "BENEFIT_PLAN_DELETED", entity: "BenefitPlan", entityId: id, meta: { name: plan.name } }, tx);
    return { deleted: true, deactivated: false };
  });
  return Response.json(result);
});
