import { z } from "zod";
import { db } from "@/lib/db";
import { plantIdsFor } from "@/lib/plant-scope";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { readSteps } from "@/lib/approvals";
import { cancelVehiclePass, deskAccess, expireVehiclePasses, seesContact, vehicleGateIn, vehicleGateOut, vehiclePassViews } from "@/lib/gate";
import "@/lib/handlers/vehicle-pass";

type Ctx = { params: Promise<{ id: string }> };

/** One vehicle pass: its requester, the plant's desk, ADMIN/HR, or an approver in its chain (without phone). */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  await expireVehiclePasses(db, session.companyId);
  const row = await db.vehiclePass.findFirst({ where: { id, companyId: session.companyId } });
  if (!row) return jsonError("Vehicle pass not found", 404);
  const desk = await deskAccess(session);
  // Plant-limited HR sees passes (and contacts) of its own plants only.
  let visible = seesContact(session, desk, row, await plantIdsFor(session));
  if (!visible && row.approvalRequestId) {
    const request = await db.approvalRequest.findFirst({ where: { id: row.approvalRequestId, companyId: session.companyId }, select: { stepsJson: true } });
    visible = !!request && readSteps(request.stepsJson).some((step) => step.userIds.includes(session.sub));
  }
  if (!visible) return jsonError("Vehicle pass not found", 404);
  return Response.json({ pass: (await vehiclePassViews(db, session, desk, [row]))[0] });
});

const weight = z.number().positive().max(200_000).optional();
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("in"), weightKg: weight }),
  z.object({ action: z.literal("out"), weightKg: weight }),
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500) }),
]);

export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const d = parsed.data;
  const desk = await deskAccess(session);
  if (d.action !== "cancel" && !desk) return jsonError("You do not have permission for this action", 403);
  const now = new Date();
  const pass = await db.$transaction((tx) => {
    if (d.action === "in") return vehicleGateIn(tx, session, desk, id, { weightKg: d.weightKg }, now);
    if (d.action === "out") return vehicleGateOut(tx, session, desk, id, { weightKg: d.weightKg }, now);
    return cancelVehiclePass(tx, session, id, d.reason);
  });
  return Response.json({ pass: (await vehiclePassViews(db, session, desk, [pass], now))[0] });
});
