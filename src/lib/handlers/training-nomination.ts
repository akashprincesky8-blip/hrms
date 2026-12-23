import type { ApprovalRequest, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { writeAudit } from "../audit";
import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { notifyEmployee, personName } from "../notify";
import { lockAssignment, TRAINING_ENTITY, TRAINING_LINK, TRAINING_MODULE } from "../training";

/**
 * TRAINING_NOMINATION: a manager nominates a team member for a programme
 * (optionally a session; the seat is held while the nomination waits).
 * Approval turns the nomination into an assignment (ASSIGNED); rejection or
 * cancellation closes it (REJECTED / CANCELLED) and frees the seat. The row
 * is unique per employee and programme, so a later nomination reuses it.
 */

type Tx = Prisma.TransactionClient;

async function load(tx: Tx, request: ApprovalRequest) {
  if (request.entityType !== TRAINING_ENTITY) throw new ApiError(400, "This approval is not a training nomination");
  const a = await lockAssignment(tx, request.entityId, request.companyId);
  return a;
}

async function close(tx: Tx, request: ApprovalRequest, status: "REJECTED" | "CANCELLED") {
  const a = await load(tx, request);
  // Already moved on (e.g. HR assigned it directly meanwhile): nothing to undo.
  if (a.status !== "NOMINATED" || a.approvalRequestId !== request.id) return;
  await tx.trainingAssignment.update({ where: { id: a.id }, data: { status, sessionId: null } });
  await writeAudit({ companyId: request.companyId, action: `TRAINING_NOMINATION_${status}`, entity: TRAINING_ENTITY, entityId: a.id, meta: { approvalRequestId: request.id, programId: a.programId, employeeId: a.employeeId } }, tx);
}

export const trainingNominationHandler: ApprovalHandler = {
  async onApproved(tx, request) {
    const a = await load(tx, request);
    if (a.status !== "NOMINATED" || a.approvalRequestId !== request.id) throw new ApiError(409, "This nomination is no longer pending");
    if (a.employee.status === "EXITED") throw new ApiError(409, `${personName(a.employee)} has exited; reject this nomination`);
    if (!a.program.isActive) throw new ApiError(409, "The programme was deactivated; reject this nomination");
    // A cancelled session releases its seats; keep the assignment, unscheduled.
    let sessionId = a.sessionId;
    if (sessionId) {
      const s = await tx.trainingSession.findFirst({ where: { id: sessionId, companyId: request.companyId }, select: { status: true } });
      if (!s || s.status === "CANCELLED") sessionId = null;
    }
    await tx.trainingAssignment.update({ where: { id: a.id }, data: { status: "ASSIGNED", sessionId } });
    await writeAudit({ companyId: request.companyId, action: "TRAINING_NOMINATION_APPROVED", entity: TRAINING_ENTITY, entityId: a.id, meta: { approvalRequestId: request.id, programId: a.programId, employeeId: a.employeeId, sessionId } }, tx);
    await notifyEmployee(tx, request.companyId, a.employeeId, { type: "TRAINING", title: `Training assigned: ${a.program.title}`.slice(0, 190), body: a.dueDate ? `Complete by ${a.dueDate.toISOString().slice(0, 10)}` : null, link: TRAINING_LINK });
  },
  onRejected: (tx, request) => close(tx, request, "REJECTED"),
  onCancelled: (tx, request) => close(tx, request, "CANCELLED"),
  describe: (request) => request.title,
};

registerApprovalHandler(TRAINING_MODULE, trainingNominationHandler);
