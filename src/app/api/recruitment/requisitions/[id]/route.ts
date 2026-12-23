import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { approvalHistory } from "@/lib/approvals";
import { REQUISITION_ENTITY, requisitionWhere } from "@/lib/recruitment";
import { endRequisition, submitRequisition } from "@/lib/handlers/requisition";
import { peopleNames, reasonSchema, recruitmentSession, serializeRequisitions } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const include = { openings: { select: { id: true, isOpen: true, openings: true } } } as const;

/** Detail: the requisition, its openings and its approval history. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  const { id } = await ctx.params;
  const row = await db.jobRequisition.findFirst({ where: { AND: [{ id }, requisitionWhere(viewer)] }, include });
  if (!row) return jsonError("Requisition not found", 404);
  const [requisition] = await serializeRequisitions(viewer, [row]);
  const [openings, history] = await Promise.all([
    db.jobOpening.findMany({ where: { companyId: session.companyId, requisitionId: id }, select: { id: true, title: true, openings: true, isOpen: true, closesOn: true, postedAt: true, _count: { select: { applications: true } } }, orderBy: { postedAt: "desc" } }),
    approvalHistory(session.companyId, REQUISITION_ENTITY, id),
  ]);
  const nameOf = await peopleNames(viewer, history.flatMap((h) => h.actions.map((a) => a.actorUserId)));
  return Response.json({
    requisition,
    openings: openings.map((o) => ({ id: o.id, title: o.title, openings: o.openings, isOpen: o.isOpen, closesOn: o.closesOn, postedAt: o.postedAt, candidates: o._count.applications })),
    approvals: history.map((h) => ({ id: h.id, status: h.status, createdAt: h.createdAt, actions: h.actions.map((a) => ({ decision: a.decision, comment: a.comment, createdAt: a.createdAt, by: nameOf(a.actorUserId) })) })),
  });
});

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit") }),
  z.object({ action: z.literal("cancel"), reason: reasonSchema }),
  z.object({ action: z.literal("close"), reason: reasonSchema }),
]);

/**
 * submit – a DRAFT, by the person who raised it
 * cancel – DRAFT (raiser or HR), PENDING (raiser or an administrator, via the approval engine), APPROVED with nobody hired (HR)
 * close  – APPROVED, by HR (recruitment.manage); its openings close
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const visible = await db.jobRequisition.findFirst({ where: { AND: [{ id }, requisitionWhere(viewer)] }, select: { id: true } });
  if (!visible) return jsonError("Requisition not found", 404);
  const body = parsed.data;
  const requisition = await db.$transaction((tx) => body.action === "submit"
    ? submitRequisition(tx, session, id)
    : endRequisition(tx, viewer, id, body.action, body.reason));
  return Response.json({ requisition: { id: requisition.id, status: requisition.status, approvalRequestId: requisition.approvalRequestId } });
});
