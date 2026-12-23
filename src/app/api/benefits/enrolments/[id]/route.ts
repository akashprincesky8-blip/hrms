import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { approvalHistory, approvalPeople, cancelApproval } from "@/lib/approvals";
import { notifyEmployee } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, parseDateOnly } from "@/lib/utils";
import { BENEFIT_ENTITY, BENEFITS_LINK } from "@/lib/benefits";
import "@/lib/handlers/benefit-enrolment";
import { enrolmentInclude, serializeEnrolment, visibleEnrolments } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** One enrolment with its approval history (within the viewer's `benefits.enrol` scope). */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "benefits.enrol", "OWN");
  const { id } = await ctx.params;
  const row = await db.benefitEnrolment.findFirst({ where: { AND: [{ id }, await visibleEnrolments(session, scope)] }, include: enrolmentInclude });
  if (!row) return jsonError("Enrolment not found", 404);
  const approvals = await approvalHistory(session.companyId, BENEFIT_ENTITY, id);
  const people = await approvalPeople(session.companyId, [row.requestedById, ...approvals.flatMap((a) => a.actions.map((x) => x.actorUserId))]);
  return Response.json({
    enrolment: { ...serializeEnrolment(row), requestedBy: people[row.requestedById]?.name ?? null },
    approvals: approvals.map((a) => ({
      id: a.id, status: a.status, createdAt: a.createdAt, decidedAt: a.decidedAt,
      actions: a.actions.map((x) => ({ decision: x.decision, comment: x.comment, createdAt: x.createdAt, by: people[x.actorUserId]?.name ?? null })),
    })),
  });
});

const actionSchema = z.discriminatedUnion("action", [
  // HR: stop an active enrolment; `endsOn` is the last covered day.
  z.object({ action: z.literal("end"), endsOn: dateOnlySchema, reason: z.string().trim().min(1, "Give a reason").max(500) }),
  // Requester (or an administrator): withdraw a pending enrolment.
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(1, "Give a reason").max(1000) }),
]);

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const d = parsed.data;

  if (d.action === "end") {
    await requirePermission(session, "benefits.manage", "COMPANY");
    const visible = await db.benefitEnrolment.findFirst({ where: { AND: [{ id }, await visibleEnrolments(session, "COMPANY")] }, select: { id: true } });
    if (!visible) return jsonError("Enrolment not found", 404);
    const endsOn = parseDateOnly(d.endsOn)!;
    const enrolment = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "BenefitEnrolment" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
      if (!rows.length) throw new ApiError(404, "Enrolment not found");
      const before = await tx.benefitEnrolment.findUniqueOrThrow({ where: { id } });
      if (before.status !== "ACTIVE") throw new ApiError(409, "Only an active enrolment can be ended");
      if (endsOn < before.startsOn) throw new ApiError(400, "The end date cannot be before the cover started");
      if (before.endsOn && endsOn > before.endsOn) throw new ApiError(400, "The end date cannot be after the current end date");
      // Days after the new end lose their premium: those months must still be open.
      await assertPayrollOpen(tx, session.companyId, addCalendarDays(endsOn, 1), before.endsOn, "Ending this enrolment");
      const updated = await tx.benefitEnrolment.update({ where: { id }, data: { status: "ENDED", endsOn }, include: enrolmentInclude });
      await writeAudit({
        companyId: session.companyId, userId: session.sub, action: "BENEFIT_ENROLMENT_ENDED", entity: BENEFIT_ENTITY, entityId: id,
        meta: { endsOn: d.endsOn, previousEndsOn: before.endsOn?.toISOString().slice(0, 10) ?? null, reason: d.reason, planId: before.planId, employeeId: before.employeeId },
      }, tx);
      await notifyEmployee(tx, session.companyId, before.employeeId, { type: "BENEFIT", title: `Benefit cover ends on ${d.endsOn}: ${updated.plan.name}`, link: BENEFITS_LINK });
      return updated;
    });
    return Response.json({ enrolment: serializeEnrolment(enrolment) });
  }

  // cancel
  const scope = await requirePermission(session, "benefits.enrol", "OWN");
  const row = await db.benefitEnrolment.findFirst({ where: { AND: [{ id }, await visibleEnrolments(session, scope)] }, select: { id: true, status: true, approvalRequestId: true } });
  if (!row) return jsonError("Enrolment not found", 404);
  if (row.status !== "PENDING" || !row.approvalRequestId) return jsonError("Only a pending enrolment can be withdrawn", 409);
  const requestId = row.approvalRequestId;
  await db.$transaction((tx) => cancelApproval(tx, { requestId, session, reason: d.reason }));
  const updated = await db.benefitEnrolment.findUniqueOrThrow({ where: { id }, include: enrolmentInclude });
  return Response.json({ enrolment: serializeEnrolment(updated) });
});
