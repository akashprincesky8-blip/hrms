import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { BENEFIT_KINDS, KIND_LABELS } from "@/lib/benefits";
import { parseDateOnly } from "@/lib/utils";
import { planSchema, serializePlan } from "./_lib";

/**
 * Benefit plans. Everyone who may enrol sees the active plans; holders of
 * `benefits.manage` (HR/ADMIN by default) see every plan with its enrolment
 * counts and may add plans.
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const manage = (await permissionScope(session, "benefits.manage")) !== "NONE";
  if (!manage) await requirePermission(session, "benefits.enrol", "OWN");
  const plans = await db.benefitPlan.findMany({
    where: { companyId: session.companyId, ...(manage ? {} : { isActive: true }) },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    include: { _count: { select: { enrolments: true } } },
  });
  const live = manage && plans.length
    ? await db.benefitEnrolment.groupBy({ by: ["planId", "status"], where: { companyId: session.companyId, status: { in: ["PENDING", "ACTIVE"] } }, _count: { _all: true } })
    : [];
  return Response.json({
    plans: plans.map((plan) => ({
      ...serializePlan(plan, manage),
      ...(manage ? {
        enrolments: {
          total: plan._count.enrolments,
          active: live.find((g) => g.planId === plan.id && g.status === "ACTIVE")?._count._all ?? 0,
          pending: live.find((g) => g.planId === plan.id && g.status === "PENDING")?._count._all ?? 0,
        },
      } : {}),
    })),
    kinds: BENEFIT_KINDS.map((value) => ({ value, label: KIND_LABELS[value] })),
    viewer: { canManage: manage },
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "benefits.manage", "COMPANY");
  const parsed = planSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the plan details"));
  const d = parsed.data;
  if (d.coverTo && d.coverTo < d.coverFrom) return jsonError("Cover end date cannot be before the start date");
  const plan = await db.$transaction(async (tx) => {
    const created = await tx.benefitPlan.create({
      data: {
        companyId: session.companyId, name: d.name, kind: d.kind, provider: d.provider ?? null, policyNumber: d.policyNumber ?? null,
        sumInsured: d.sumInsured ?? null, employeeMonthly: d.employeeMonthly, employerMonthly: d.employerMonthly,
        coverFrom: parseDateOnly(d.coverFrom)!, coverTo: d.coverTo ? parseDateOnly(d.coverTo) : null,
        deductViaPayroll: d.deductViaPayroll, maxDependants: d.maxDependants, notes: d.notes ?? null,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "BENEFIT_PLAN_CREATED", entity: "BenefitPlan", entityId: created.id, meta: { name: d.name, kind: d.kind } }, tx);
    return created;
  });
  return Response.json({ plan: serializePlan(plan, true) }, { status: 201 });
});
