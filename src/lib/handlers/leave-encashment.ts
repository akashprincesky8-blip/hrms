import type { ApprovalRequest, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { writeAudit } from "../audit";
import { notifyEmployee } from "../notify";
import { settleReservedDays } from "../encashment";

/**
 * In-service leave encashment (module LEAVE_ENCASHMENT).
 *
 *   POST /api/leave/encashments -> PENDING row (days reserved in LeaveBalance.pending) + approval
 *     approved  -> APPROVED, days move pending -> used (same transaction)
 *     rejected  -> REJECTED, reserved days released
 *     cancelled -> CANCELLED, reserved days released
 *   Payroll then pays APPROVED IN_SERVICE rows with payslipId null whose
 *   basisJson.payMonth <= the run month as an earning, and marks them APPLIED.
 */

type Tx = Prisma.TransactionClient;
export const LEAVE_ENCASHMENT_ENTITY = "LeaveEncashment";
export const LEAVE_ENCASHMENT_LINK = "/leave/encashment";

async function lockEncashment(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== LEAVE_ENCASHMENT_ENTITY) throw new ApiError(400, "This approval is not a leave encashment");
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "LeaveEncashment" WHERE id = ${request.entityId} AND "companyId" = ${request.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Leave encashment not found");
  return tx.leaveEncashment.findUniqueOrThrow({ where: { id: request.entityId }, include: { leaveType: { select: { name: true } } } });
}

async function finalAction(tx: Tx, request: ApprovalRequest) {
  return tx.approvalAction.findFirst({ where: { requestId: request.id }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
}

async function close(tx: Tx, request: ApprovalRequest, status: "REJECTED" | "CANCELLED") {
  const row = await lockEncashment(tx, request);
  // Already closed (e.g. cancelled from the encashment page first): nothing to release twice.
  if (row.status !== "PENDING") return;
  await settleReservedDays(tx, row, "RELEASED");
  await tx.leaveEncashment.update({ where: { id: row.id }, data: { status } });
  const action = await finalAction(tx, request);
  await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: `LEAVE_ENCASHMENT_${status}`, entity: LEAVE_ENCASHMENT_ENTITY, entityId: row.id,
    meta: { approvalRequestId: request.id, days: Number(row.days), note: action?.comment ?? null } }, tx);
  if (status === "REJECTED")
    await notifyEmployee(tx, request.companyId, row.employeeId, {
      title: `Your ${row.leaveType.name} encashment was rejected`, body: `${Number(row.days)} day(s)${action?.comment ? ` · ${action.comment}` : ""}`, link: LEAVE_ENCASHMENT_LINK, type: "LEAVE",
    });
}

export const leaveEncashmentHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const row = await lockEncashment(tx, request);
    if (row.status !== "PENDING" || row.context !== "IN_SERVICE") throw new ApiError(409, "This leave encashment is no longer waiting for approval");
    const employee = await tx.employee.findFirst({ where: { id: row.employeeId, companyId: request.companyId }, select: { status: true } });
    if (!employee || employee.status === "EXITED") throw new ApiError(409, "The employee has exited: encash the balance in the full and final settlement instead");
    await settleReservedDays(tx, row, "APPROVED");
    await tx.leaveEncashment.update({ where: { id: row.id }, data: { status: "APPROVED" } });
    const action = await finalAction(tx, request);
    await writeAudit({ companyId: request.companyId, userId: action?.actorUserId, action: "LEAVE_ENCASHMENT_APPROVED", entity: LEAVE_ENCASHMENT_ENTITY, entityId: row.id,
      meta: { approvalRequestId: request.id, days: Number(row.days), amount: Number(row.amount) } }, tx);
    await notifyEmployee(tx, request.companyId, row.employeeId, {
      title: `Your ${row.leaveType.name} encashment was approved`, body: `${Number(row.days)} day(s) will be paid with payroll`, link: LEAVE_ENCASHMENT_LINK, type: "LEAVE",
    });
  },
  onRejected: (tx, request) => close(tx, request, "REJECTED"),
  onCancelled: (tx, request) => close(tx, request, "CANCELLED"),
  describe: (request) => request.title,
};

registerApprovalHandler("LEAVE_ENCASHMENT", leaveEncashmentHandler);
