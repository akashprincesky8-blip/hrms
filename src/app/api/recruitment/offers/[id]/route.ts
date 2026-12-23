import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { logError } from "@/lib/logger";
import { approvalHistory } from "@/lib/approvals";
import { OFFER_ENTITY, offerWhere } from "@/lib/recruitment";
import { expireOffers, offerAction } from "@/lib/handlers/offer";
import { idSchema, offerInclude, orgNames, peopleNames, recruitmentSession, serializeOffer } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** Detail: the offer, its letters (rendered text) and approval history. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  if (!viewer.canSeeOffers) return jsonError("You do not have permission for this action", 403);
  const { id } = await ctx.params;
  await db.$transaction((tx) => expireOffers(tx, session.companyId)).catch((error) => logError("offers", error, { step: "expire" }));
  const row = await db.offer.findFirst({ where: { AND: [{ id }, offerWhere(viewer)] }, include: offerInclude });
  if (!row) return jsonError("Offer not found", 404);
  const [offer] = await serializeOffer(viewer, [row], await orgNames(session.companyId));
  const [letters, history] = await Promise.all([
    db.issuedLetter.findMany({ where: { companyId: session.companyId, entityType: OFFER_ENTITY, entityId: id }, select: { id: true, refNo: true, subject: true, body: true, issuedOn: true, recipient: true }, orderBy: { createdAt: "desc" } }),
    approvalHistory(session.companyId, OFFER_ENTITY, id),
  ]);
  const nameOf = await peopleNames(viewer, history.flatMap((h) => h.actions.map((a) => a.actorUserId)));
  return Response.json({
    offer, letters,
    approvals: history.map((h) => ({ id: h.id, status: h.status, createdAt: h.createdAt, actions: h.actions.map((a) => ({ decision: a.decision, comment: a.comment, createdAt: a.createdAt, by: nameOf(a.actorUserId) })) })),
  });
});

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit") }),
  z.object({ action: z.literal("send"), templateId: idSchema.nullable().optional() }),
  z.object({ action: z.literal("accept") }),
  z.object({ action: z.literal("decline"), reason: z.string().trim().min(3, "Record why the candidate declined").max(1000) }),
  z.object({ action: z.literal("withdraw"), reason: z.string().trim().min(5, "Reason must be at least 5 characters").max(1000) }),
]);

/** submit / send / accept / decline / withdraw (recruitment.manage); see src/lib/handlers/offer.ts. */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const body = parsed.data;
  await db.$transaction((tx) => expireOffers(tx, session.companyId)).catch((error) => logError("offers", error, { step: "expire" }));
  const offer = await db.$transaction((tx) => offerAction(tx, viewer, id, body.action, {
    reason: "reason" in body ? body.reason : null, templateId: "templateId" in body ? body.templateId ?? null : null,
  }));
  return Response.json({ offer: { id: offer.id, status: offer.status, approvalRequestId: offer.approvalRequestId, letterId: offer.letterId } });
});
