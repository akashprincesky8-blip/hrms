import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { getApprovalHandler } from "@/lib/approval-handlers";
// Module approval handlers (each registers itself on import).
import "@/lib/handlers/attendance-lock";
import "@/lib/handlers/separation";
import "@/lib/handlers/shift-swap";
import "@/lib/handlers/benefit-enrolment";
import "@/lib/handlers/canteen-policy";
import "@/lib/handlers/increment";
import "@/lib/handlers/salary-hold";
import "@/lib/handlers/form16";
import "@/lib/handlers/leave-encashment";
import "@/lib/handlers/appraisal";
import "@/lib/handlers/asset-recovery";
import "@/lib/handlers/disciplinary";
import "@/lib/handlers/visitor-pass";
import "@/lib/handlers/vehicle-pass";
import "@/lib/handlers/training-nomination";
import "@/lib/handlers/requisition";
import "@/lib/handlers/offer";
import {
  APPROVER_TYPE_LABELS, approvalModuleLabel, approvalPeople, approverCapacity, cancelApproval, companyToday, decideApproval, readSteps,
} from "@/lib/approvals";
// Each module that uses the approval engine registers its handler in its own
// server file; import that file here so final decisions can apply it, e.g.
//   import "@/lib/offers-approval";

type Ctx = { params: Promise<{ id: string }> };

/** Detail with the resolved chain and every action. Visible to the requester, any approver, a delegate of the current level, and ADMIN/HR. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const request = await db.approvalRequest.findFirst({ where: { id, companyId: session.companyId }, include: { actions: { orderBy: { createdAt: "asc" } } } });
  if (!request) return jsonError("Approval request not found", 404);
  const steps = readSteps(request.stepsJson);
  const capacity = await approverCapacity(db, request, session);

  const involved = new Set<string>([
    ...(request.requesterUserId ? [request.requesterUserId] : []),
    ...steps.flatMap((step) => step.userIds),
    ...request.actions.flatMap((action) => [action.actorUserId, action.onBehalfOf].filter((v): v is string => !!v)),
  ]);
  let visible = ["ADMIN", "HR"].includes(session.role) || involved.has(session.sub) || capacity.allowed;
  if (!visible) {
    // A delegate of any approver in the chain may follow the request too.
    const today = await companyToday(db, session.companyId);
    visible = (await db.approvalDelegation.count({
      where: { companyId: session.companyId, toUserId: session.sub, fromUserId: { in: steps.flatMap((s) => s.userIds) }, startsOn: { lte: today }, endsOn: { gte: today }, OR: [{ module: null }, { module: request.module }] },
    })) > 0;
  }
  if (!visible) return jsonError("Approval request not found", 404);

  const people = await approvalPeople(session.companyId, [...involved]);
  return Response.json({
    request: {
      id: request.id, module: request.module, moduleLabel: approvalModuleLabel(request.module),
      entityType: request.entityType, entityId: request.entityId, title: request.title,
      description: getApprovalHandler(request.module)?.describe?.(request) ?? null,
      requesterUserId: request.requesterUserId, subjectEmployeeId: request.subjectEmployeeId,
      status: request.status, currentLevel: request.currentLevel, amount: request.amount, days: request.days,
      dueAt: request.dueAt, decidedAt: request.decidedAt, createdAt: request.createdAt, isDefaultPolicy: request.policyId == null,
      steps: steps.map((step) => ({ ...step, typeLabel: APPROVER_TYPE_LABELS[step.approverType] ?? step.approverType })),
      actions: request.actions,
    },
    people,
    canDecide: capacity.allowed,
    onBehalfOf: capacity.allowed ? capacity.onBehalfOf : null,
    /** The session decides a stuck level as an administrator (no listed approver can). */
    fallback: capacity.allowed ? capacity.fallback ?? null : null,
    // An administrator cannot cancel a request about themself raised by someone else (cancelApproval refuses it too).
    canCancel: request.status === "PENDING" && (request.requesterUserId === session.sub
      || (session.role === "ADMIN" && !(request.subjectEmployeeId && request.subjectEmployeeId === session.employeeId))),
  });
});

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), comment: z.string().max(1000).optional() }),
  z.object({ action: z.literal("reject"), comment: z.string().trim().min(1, "Add a comment explaining the rejection").max(1000) }),
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(1, "Give a reason for cancelling").max(1000) }),
]);

export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose approve, reject or cancel"));
  const body = parsed.data;
  const result = await db.$transaction(
    (tx) => body.action === "cancel"
      ? cancelApproval(tx, { requestId: id, session, reason: body.reason })
      : decideApproval(tx, { requestId: id, session, decision: body.action === "approve" ? "APPROVE" : "REJECT", comment: body.comment }),
    { timeout: 20_000 },
  );
  return Response.json(result);
});
