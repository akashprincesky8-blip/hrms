import { z } from "zod";
import { db } from "@/lib/db";
import { plantIdsFor } from "@/lib/plant-scope";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { readSteps } from "@/lib/approvals";
import {
  ID_TYPES, cancelVisitorPass, checkInVisitor, checkOutVisitor, deskAccess, deskCovers, expireVisitorPasses, seesContact, setVisitorBlacklist, visitorPassViews,
} from "@/lib/gate";
import "@/lib/handlers/visitor-pass";

type Ctx = { params: Promise<{ id: string }> };

/** One visitor pass: its creator, host, the plant's desk, ADMIN/HR, or an approver in its chain (without phone). */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  await expireVisitorPasses(db, session.companyId);
  const row = await db.visitorPass.findFirst({ where: { id, companyId: session.companyId }, include: { visitor: true } });
  if (!row) return jsonError("Visitor pass not found", 404);
  const desk = await deskAccess(session);
  // Plant-limited HR sees passes (and contacts) of its own plants only.
  let visible = seesContact(session, desk, row, await plantIdsFor(session));
  if (!visible && row.approvalRequestId) {
    const request = await db.approvalRequest.findFirst({ where: { id: row.approvalRequestId, companyId: session.companyId }, select: { stepsJson: true } });
    visible = !!request && readSteps(request.stepsJson).some((step) => step.userIds.includes(session.sub));
  }
  if (!visible) return jsonError("Visitor pass not found", 404);
  return Response.json({ pass: (await visitorPassViews(db, session, desk, [row]))[0] });
});

const reason = z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500);
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check-in"), safetyBriefed: z.boolean(), idType: z.enum(ID_TYPES).optional(), idNumber: z.string().trim().max(40).optional() }),
  z.object({ action: z.literal("check-out"), note: z.string().trim().max(300).optional() }),
  z.object({ action: z.literal("cancel"), reason }),
  z.object({ action: z.literal("blacklist"), blacklisted: z.boolean(), reason }),
]);

export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const d = parsed.data;
  const desk = await deskAccess(session);
  const now = new Date();

  if (d.action === "blacklist") {
    // Blocking applies company-wide: only an unrestricted desk (gate.security COMPANY, no plant limits) may do it.
    if ((await permissionScope(session, "gate.security")) !== "COMPANY" || desk?.plants !== null) return jsonError("You do not have permission for this action", 403);
    const pass = await db.visitorPass.findFirst({ where: { id, companyId: session.companyId }, select: { visitorId: true, locationId: true } });
    if (!pass || !deskCovers(desk, pass.locationId)) return jsonError("Visitor pass not found", 404);
    const result = await db.$transaction((tx) => setVisitorBlacklist(tx, session, pass.visitorId, d.blacklisted, d.reason));
    return Response.json({ visitor: result });
  }

  if ((d.action === "check-in" || d.action === "check-out") && !desk) return jsonError("You do not have permission for this action", 403);
  const updated = await db.$transaction((tx) => {
    if (d.action === "check-in") return checkInVisitor(tx, session, desk, id, { safetyBriefed: d.safetyBriefed, idType: d.idType, idNumber: d.idNumber }, now);
    if (d.action === "check-out") return checkOutVisitor(tx, session, desk, id, { note: d.note }, now);
    return cancelVisitorPass(tx, session, id, d.reason);
  });
  const row = await db.visitorPass.findUniqueOrThrow({ where: { id: updated.id }, include: { visitor: true } });
  return Response.json({ pass: (await visitorPassViews(db, session, desk, [row], now))[0] });
});
