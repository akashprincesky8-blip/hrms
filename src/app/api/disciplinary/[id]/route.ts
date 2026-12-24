import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import {
  ACTIONS, APPEAL_OUTCOMES, MAX_WINDOW_DAYS, addNote, canManageCase, closeCase, decideAppeal, extendReply, fileAppeal, issueShowCause, proposeAction,
  recordReply, withdrawCase,
} from "@/lib/disciplinary";
import { caseDetail, fineWarning, fineWarnings, loadCase } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** The case as the viewer may see it (404 when they may not). */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const detail = await caseDetail(session, id);
  if (!detail) return jsonError("Case not found", 404);
  return Response.json(detail);
});

const text = (max: number) => z.string().trim().min(1).max(max);
const date = dateOnlySchema.transform((value) => parseDateOnly(value)!);
const days = z.number().int().min(1).max(MAX_WINDOW_DAYS);
const id64 = z.string().trim().min(1).max(64);
const amount = z.number().positive().max(10_000_000).transform((value) => Math.round(value * 100) / 100);

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("show_cause"), allegation: z.string().trim().max(4000).optional(), replyDays: days.optional(), replyBy: date.optional(), templateId: id64.optional() }),
  z.object({ action: z.literal("extend_reply"), replyBy: date }),
  z.object({ action: z.literal("reply"), text: text(8000), on: date.optional(), documentId: id64.optional() }),
  z.object({ action: z.literal("note"), kind: z.enum(["NOTE", "ENQUIRY", "HEARING"]), on: date.optional(), note: text(8000) }),
  z.object({
    action: z.literal("propose"), proposed: z.enum(ACTIONS), note: text(4000),
    actionFrom: date.optional(), actionTo: date.optional(), fineAmount: amount.optional(), appealDays: days.optional(),
  }),
  z.object({ action: z.literal("appeal"), grounds: text(8000) }),
  z.object({
    action: z.literal("decide_appeal"), outcome: z.enum(APPEAL_OUTCOMES), decision: text(4000), newAction: z.enum(ACTIONS).optional(),
    actionFrom: date.optional(), actionTo: date.optional(), fineAmount: amount.optional(), templateId: id64.optional(),
  }),
  z.object({ action: z.literal("close"), note: z.string().trim().max(2000).optional() }),
  z.object({ action: z.literal("withdraw"), reason: text(2000) }),
]);

/**
 * Case steps. The employee concerned may reply and appeal; everything else
 * needs `disciplinary.decide` covering the employee (never on one's own
 * case), except that the raiser may withdraw a case that is still OPEN.
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the case details"));
  const d = parsed.data;
  const found = await loadCase(session, id);
  if (!found) return jsonError("Case not found", 404);
  const { kase, access } = found;
  const subject = access === "SUBJECT";
  const manager = !subject && (await canManageCase(session, kase));

  if (d.action === "appeal") {
    if (!subject) return jsonError("Only the employee concerned can appeal", 403);
  } else if (d.action === "reply") {
    if (!subject && !manager) return jsonError("You do not have permission for this action", 403);
  } else if (d.action === "withdraw") {
    if (!manager && access !== "RAISER") return jsonError("You do not have permission for this action", 403);
  } else if (!manager) return jsonError("You do not have permission for this action", 403);

  let letterId: string | null = null;
  let approvalRequestId: string | null = null;
  // A proposed fine above the pay policy's cap: the approvers' wording goes on the approval.
  const proposedFine = d.action === "propose" && d.proposed === "FINE" && d.fineAmount ? await fineWarnings(session.companyId, kase.employeeId, d.fineAmount) : null;
  await db.$transaction(async (tx) => {
    switch (d.action) {
      case "show_cause":
        letterId = (await issueShowCause(tx, session, kase.id, { allegation: d.allegation, replyDays: d.replyDays, replyBy: d.replyBy, templateId: d.templateId })).id;
        break;
      case "extend_reply":
        await extendReply(tx, session, kase.id, d.replyBy);
        break;
      case "reply":
        await recordReply(tx, session, kase.id, { text: d.text, on: d.on, documentId: d.documentId }, subject);
        break;
      case "note":
        await addNote(tx, session, kase.id, { kind: d.kind, on: d.on, note: d.note });
        break;
      case "propose":
        approvalRequestId = (await proposeAction(tx, session, kase.id, { action: d.proposed, note: d.note, actionFrom: d.actionFrom, actionTo: d.actionTo, fineAmount: d.fineAmount, appealDays: d.appealDays, approverNotice: proposedFine?.approvers ?? null })).id;
        break;
      case "appeal":
        await fileAppeal(tx, session, kase.id, d.grounds);
        break;
      case "decide_appeal":
        letterId = (await decideAppeal(tx, session, kase.id, { outcome: d.outcome, decision: d.decision, newAction: d.newAction, actionFrom: d.actionFrom, actionTo: d.actionTo, fineAmount: d.fineAmount, templateId: d.templateId })).id;
        break;
      case "close":
        await closeCase(tx, session, kase.id, d.note);
        break;
      case "withdraw":
        await withdrawCase(tx, session, kase.id, d.reason, manager);
        break;
    }
  });
  // A fine above the pay policy's cap (or beyond its recovery period) is still recorded; the decider is told how payroll will recover it.
  const fineAmount = d.action === "propose" && d.proposed === "FINE" ? d.fineAmount
    : d.action === "decide_appeal" && d.outcome === "MODIFIED" && d.newAction === "FINE" ? d.fineAmount : undefined;
  const warning = proposedFine ? proposedFine.decider : fineAmount ? await fineWarning(session.companyId, kase.employeeId, fineAmount) : null;
  const detail = await caseDetail(session, kase.id);
  return Response.json({ ...detail, letterId, approvalRequestId, warning });
});
