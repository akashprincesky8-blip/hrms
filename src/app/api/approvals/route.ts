import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { getApprovalHandler } from "@/lib/approval-handlers";
import { APPROVAL_MODULE_LIST, approvalModuleLabel, approvalPeople, pendingApprovalsFor, readSteps } from "@/lib/approvals";
import type { ApprovalRequest } from "@prisma/client";

function summary(request: ApprovalRequest) {
  const steps = readSteps(request.stepsJson).filter((step) => !step.skipped);
  return {
    id: request.id, module: request.module, moduleLabel: approvalModuleLabel(request.module),
    entityType: request.entityType, entityId: request.entityId, title: request.title,
    description: getApprovalHandler(request.module)?.describe?.(request) ?? null,
    requesterUserId: request.requesterUserId, status: request.status,
    currentLevel: request.currentLevel, levelIndex: Math.max(1, steps.findIndex((step) => step.level === request.currentLevel) + 1), levelCount: steps.length,
    dueAt: request.dueAt, decidedAt: request.decidedAt, createdAt: request.createdAt,
  };
}

/** My inbox: requests waiting at my level (directly or delegated) and the ones I raised. */
export const GET = handle(async () => {
  const session = await requireAuth();
  const [waiting, mine] = await Promise.all([
    pendingApprovalsFor(session),
    db.approvalRequest.findMany({ where: { companyId: session.companyId, requesterUserId: session.sub }, orderBy: { createdAt: "desc" }, take: 100 }),
  ]);
  const people = await approvalPeople(session.companyId, [
    ...waiting.flatMap((r) => [r.requesterUserId, r.onBehalfOf]),
    ...mine.map((r) => r.requesterUserId),
  ]);
  return Response.json({
    viewer: { userId: session.sub, role: session.role },
    waiting: waiting.map((request) => ({ ...summary(request), onBehalfOf: request.onBehalfOf, fallback: request.fallback ?? null })),
    mine: mine.map(summary),
    people,
    modules: APPROVAL_MODULE_LIST,
  });
});
