import type { ApprovalRequest, BenefitEnrolment, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { writeAudit } from "../audit";
import { notifyEmployee, type NotificationInput } from "../notify";
import { assertPayrollOpen } from "../statutory-rules";
import { BENEFIT_ENTITY, BENEFITS_LINK } from "../benefits";

/**
 * BENEFIT_ENROLMENT approvals: approve -> ACTIVE, reject -> REJECTED,
 * cancel -> CANCELLED (each stamps `decidedAt`). Approving re-checks payroll:
 * an enrolment cannot start in a month whose payroll is already processing or
 * done (its premium would never be deducted there); reject it and enrol again
 * from an open month instead.
 */

type Tx = Prisma.TransactionClient;

async function lockEnrolment(tx: Tx, request: ApprovalRequest): Promise<BenefitEnrolment & { plan: { name: string } }> {
  if (request.entityType !== BENEFIT_ENTITY) throw new ApiError(400, "This approval is not a benefit enrolment");
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "BenefitEnrolment" WHERE id = ${request.entityId} AND "companyId" = ${request.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Benefit enrolment not found");
  return tx.benefitEnrolment.findUniqueOrThrow({ where: { id: request.entityId }, include: { plan: { select: { name: true } } } });
}

/** Tell the employee, unless they filed it themself (the engine already tells the requester). */
async function tellEmployee(tx: Tx, request: ApprovalRequest, employeeId: string, input: NotificationInput) {
  const own = await tx.employee.findFirst({ where: { id: employeeId, companyId: request.companyId }, select: { userId: true } });
  if (own?.userId && own.userId === request.requesterUserId) return;
  await notifyEmployee(tx, request.companyId, employeeId, input);
}

async function close(tx: Tx, request: ApprovalRequest, status: "REJECTED" | "CANCELLED") {
  const enrolment = await lockEnrolment(tx, request);
  if (enrolment.status !== "PENDING") return; // already settled; nothing to undo
  await tx.benefitEnrolment.update({ where: { id: enrolment.id }, data: { status, decidedAt: new Date() } });
  await writeAudit({
    companyId: request.companyId, action: status === "REJECTED" ? "BENEFIT_ENROLMENT_REJECTED" : "BENEFIT_ENROLMENT_CANCELLED",
    entity: BENEFIT_ENTITY, entityId: enrolment.id, meta: { approvalRequestId: request.id, planId: enrolment.planId, employeeId: enrolment.employeeId },
  }, tx);
  if (status === "REJECTED") {
    await tellEmployee(tx, request, enrolment.employeeId, { type: "BENEFIT", title: `Benefit enrolment rejected: ${enrolment.plan.name}`, link: BENEFITS_LINK });
  }
}

export const benefitEnrolmentHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const enrolment = await lockEnrolment(tx, request);
    if (enrolment.status !== "PENDING") throw new ApiError(409, "This enrolment is no longer pending");
    await assertPayrollOpen(tx, request.companyId, enrolment.startsOn, enrolment.endsOn, "Activating this enrolment");
    await tx.benefitEnrolment.update({ where: { id: enrolment.id }, data: { status: "ACTIVE", decidedAt: new Date() } });
    await writeAudit({
      companyId: request.companyId, action: "BENEFIT_ENROLMENT_ACTIVATED", entity: BENEFIT_ENTITY, entityId: enrolment.id,
      meta: { approvalRequestId: request.id, planId: enrolment.planId, employeeId: enrolment.employeeId, startsOn: enrolment.startsOn.toISOString().slice(0, 10) },
    }, tx);
    await tellEmployee(tx, request, enrolment.employeeId, { type: "BENEFIT", title: `Benefit enrolment approved: ${enrolment.plan.name}`, link: BENEFITS_LINK });
  },
  onRejected: (tx, request) => close(tx, request, "REJECTED"),
  onCancelled: (tx, request) => close(tx, request, "CANCELLED"),
  describe: (request) => request.title,
};

registerApprovalHandler("BENEFIT_ENROLMENT", benefitEnrolmentHandler);
