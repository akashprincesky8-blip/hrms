import { z } from "zod";
import type { EnrolmentStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { startApproval } from "@/lib/approvals";
import { permissionScope, requirePermission, scopeAtLeast } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { personName } from "@/lib/notify";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { BENEFIT_ENTITY, ENROLMENT_STATUSES, MAX_DEPENDANTS_LIMIT, dependantSchema } from "@/lib/benefits";
import { enrolmentInclude, serializeEnrolment, visibleEnrolments } from "./_lib";

/**
 * Benefit enrolments under `benefits.enrol`: OWN lists and files the
 * viewer's own; a wider scope (HR/ADMIN: COMPANY) lists and enrols the
 * employees inside it.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "benefits.enrol", "OWN");
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  const planId = url.searchParams.get("planId") || "";
  const employeeId = url.searchParams.get("employeeId") || "";
  const mine = url.searchParams.get("mine") === "1";
  if (status && !(ENROLMENT_STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${ENROLMENT_STATUSES.join(", ")}`);

  const where: Prisma.BenefitEnrolmentWhereInput = {
    AND: [
      await visibleEnrolments(session, mine ? "OWN" : scope),
      ...(status ? [{ status: status as EnrolmentStatus }] : []),
      ...(planId ? [{ planId }] : []),
      ...(employeeId ? [{ employeeId }] : []),
    ],
  };
  const rows = await db.benefitEnrolment.findMany({ where, include: enrolmentInclude, orderBy: [{ createdAt: "desc" }], take: 500 });
  const manage = (await permissionScope(session, "benefits.manage")) !== "NONE";
  return Response.json({
    enrolments: rows.map(serializeEnrolment),
    viewer: { employeeId: session.employeeId ?? null, scope, canEnrolOthers: scopeAtLeast(scope, "TEAM"), canManage: manage, sub: session.sub, admin: session.role === "ADMIN" },
  });
});

const createSchema = z.object({
  planId: z.string().trim().min(1, "Choose a plan").max(64),
  employeeId: z.string().trim().min(1).max(64).optional(),
  startsOn: dateOnlySchema,
  dependants: z.array(dependantSchema).max(MAX_DEPENDANTS_LIMIT).default([]),
});

function liveClash(error: unknown): never {
  if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This employee already has a pending or active enrolment in this plan");
  throw error;
}

/** Enrol (self, or an employee in scope) in an active plan; the enrolment waits for BENEFIT_ENROLMENT approval. */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "benefits.enrol", "OWN");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the enrolment details"));
  const d = parsed.data;
  const targetId = d.employeeId ?? session.employeeId ?? null;
  if (!targetId) return jsonError("Your login is not linked to an employee record", 403);
  const self = targetId === session.employeeId;
  if (!self && !scopeAtLeast(scope, "TEAM")) return jsonError("You may only enrol yourself", 403);
  const employee = await db.employee.findFirst({
    where: { AND: [{ id: targetId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfJoining: true, dateOfLeaving: true },
  });
  if (!employee) return jsonError("Employee not found", 404);
  if (employee.status === "EXITED") return jsonError("This employee has exited", 409);
  const startsOn = parseDateOnly(d.startsOn)!;
  const day = (date: Date) => date.toISOString().slice(0, 10);
  if (d.startsOn < day(employee.dateOfJoining)) return jsonError("Cover cannot start before the date of joining");
  if (employee.dateOfLeaving && d.startsOn > day(employee.dateOfLeaving)) return jsonError("Cover cannot start after the leaving date");
  const names = d.dependants.map((x) => x.name.toLowerCase());
  if (new Set(names).size !== names.length) return jsonError("Each dependant may be listed once");

  const enrolment = await db.$transaction(async (tx) => {
    const plan = await tx.benefitPlan.findFirst({ where: { id: d.planId, companyId: session.companyId } });
    if (!plan) throw new ApiError(404, "Benefit plan not found");
    if (!plan.isActive) throw new ApiError(409, "This plan is closed to new enrolments");
    if (startsOn < plan.coverFrom) throw new ApiError(400, `Cover under this plan starts on ${plan.coverFrom.toISOString().slice(0, 10)}`);
    if (plan.coverTo && startsOn > plan.coverTo) throw new ApiError(400, `Cover under this plan ended on ${plan.coverTo.toISOString().slice(0, 10)}`);
    if (d.dependants.length > plan.maxDependants) {
      throw new ApiError(400, plan.maxDependants ? `This plan covers at most ${plan.maxDependants} dependant(s)` : "This plan does not cover dependants");
    }
    if (await tx.benefitEnrolment.findFirst({ where: { planId: plan.id, employeeId: employee.id, status: { in: ["PENDING", "ACTIVE"] } }, select: { id: true } })) {
      throw new ApiError(409, "This employee already has a pending or active enrolment in this plan");
    }
    // An ended enrolment still covers its days up to the end date: no second cover over them.
    const ended = await tx.benefitEnrolment.findFirst({ where: { planId: plan.id, employeeId: employee.id, status: "ENDED", endsOn: { gte: startsOn } }, select: { endsOn: true } });
    if (ended) throw new ApiError(409, `The previous cover in this plan runs until ${ended.endsOn!.toISOString().slice(0, 10)}; start the new one after that`);
    await assertPayrollOpen(tx, session.companyId, startsOn, null, "Starting this enrolment");

    const created = await tx.benefitEnrolment.create({
      data: {
        companyId: session.companyId, planId: plan.id, employeeId: employee.id, startsOn,
        dependantsJson: d.dependants as unknown as Prisma.InputJsonArray,
        employeeMonthly: plan.employeeMonthly, employerMonthly: plan.employerMonthly, requestedById: session.sub,
      },
    }).catch(liveClash);
    const approval = await startApproval(tx, {
      companyId: session.companyId, module: "BENEFIT_ENROLMENT", entityType: BENEFIT_ENTITY, entityId: created.id,
      title: `Benefit enrolment: ${plan.name} for ${personName(employee)} (${employee.employeeCode})`,
      requesterUserId: session.sub, subjectEmployeeId: employee.id,
    });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "BENEFIT_ENROLMENT_REQUESTED", entity: BENEFIT_ENTITY, entityId: created.id,
      meta: { planId: plan.id, employeeId: employee.id, startsOn: d.startsOn, dependants: d.dependants.length, approvalRequestId: approval.id, self },
    }, tx);
    return tx.benefitEnrolment.update({ where: { id: created.id }, data: { approvalRequestId: approval.id }, include: enrolmentInclude });
  }).catch(liveClash);
  return Response.json({ enrolment: serializeEnrolment(enrolment) }, { status: 201 });
});
