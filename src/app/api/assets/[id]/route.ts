import { z } from "zod";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import {
  ISSUE_CONDITIONS, allowedLocationIds, assetInputError, assetInputSchema, assetWhere, lockAsset, proposeRecovery,
} from "@/lib/assets";
import { companyDay } from "@/lib/lifecycle";
import { notifyEmployee } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";

type Ctx = { params: Promise<{ id: string }> };
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const reason = z.string().trim().min(3).max(500);
const note = z.string().trim().max(500).optional();
const amount = z.number().positive().max(99999999).multipleOf(0.01).optional();
const dateOnly = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/, "Date must be in YYYY-MM-DD format");

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("issue"), employeeCode: z.string().trim().min(1).max(40), condition: z.enum(ISSUE_CONDITIONS), dueBackOn: dateOnly.optional(), note }),
  // DAMAGED proposes a recovery (if the asset policy allows one); proposedAmount below the cap needs recoveryNote.
  // FAIR (wear) proposes one only when asked (raiseRecovery), e.g. below the minimum service.
  z.object({ action: z.literal("return"), condition: z.enum(["GOOD", "FAIR", "DAMAGED"]), note, proposedAmount: amount, recoveryNote: note, raiseRecovery: z.boolean().optional() }),
  // Lost while issued (or never returned by the employee): closes the issue and proposes a recovery.
  z.object({ action: z.literal("lost"), condition: z.enum(["LOST", "NOT_RETURNED"]).default("LOST"), reason, proposedAmount: amount, recoveryNote: note }),
  z.object({ action: z.literal("repair"), note }),
  z.object({ action: z.literal("restock"), condition: z.enum(["NEW", "GOOD", "FAIR", "DAMAGED"]), note }),
  z.object({ action: z.literal("dispose"), reason }),
]);

async function manageSession() {
  const session = await requireAuth();
  const scope = await requirePermission(session, "assets.manage", "PLANT");
  return { session, scope, where: await assetWhere(session, scope) };
}

/** Edit register fields (not status). */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const { id } = await ctx.params;
  const { session, scope, where } = await manageSession();
  const parsed = assetInputSchema.partial().safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the asset details"));
  const d = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as typeof parsed.data;
  const today = await companyDay(session.companyId);
  await db.$transaction(async (tx) => {
    const asset = await lockAsset(tx, where, id);
    if (asset.status === "DISPOSED") throw new ApiError(409, "A disposed asset cannot be edited");
    const merged = {
      purchaseCost: d.purchaseCost !== undefined ? d.purchaseCost : asset.purchaseCost,
      salvageValue: d.salvageValue !== undefined ? d.salvageValue : asset.salvageValue,
      usefulLifeMonths: d.usefulLifeMonths !== undefined ? d.usefulLifeMonths : asset.usefulLifeMonths,
      depreciationMethod: d.depreciationMethod ?? asset.depreciationMethod,
      purchaseDate: d.purchaseDate !== undefined ? d.purchaseDate : asset.purchaseDate,
    };
    const invalid = assetInputError(merged, today);
    if (invalid) throw new ApiError(400, invalid);
    if (d.locationId !== undefined) {
      const allowed = await allowedLocationIds(session, scope);
      if (allowed && !d.locationId) throw new ApiError(400, "Choose the plant the asset belongs to");
      if (d.locationId) {
        const location = await tx.location.findFirst({ where: { id: d.locationId, companyId: session.companyId }, select: { id: true } });
        if (!location || (allowed && !allowed.includes(location.id))) throw new ApiError(404, "Plant not found");
      }
    }
    if (d.assetTag) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`asset-tag:${session.companyId}`}))`;
      if (await tx.asset.count({ where: { companyId: session.companyId, id: { not: id }, assetTag: { equals: d.assetTag, mode: "insensitive" } } }))
        throw new ApiError(409, "That asset tag is already in use");
    }
    await tx.asset.update({
      where: { id },
      data: { ...d, purchaseDate: d.purchaseDate === undefined ? undefined : d.purchaseDate ? day(d.purchaseDate) : null },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ASSET_UPDATED", entity: "Asset", entityId: id, meta: { fields: Object.keys(d) } }, tx);
  });
  return Response.json({ ok: true });
});

/** Delete a register entry that was never issued and has no recovery; otherwise dispose of it. */
export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const { id } = await ctx.params;
  const { session, where } = await manageSession();
  await db.$transaction(async (tx) => {
    const asset = await lockAsset(tx, where, id);
    if (asset.isAssigned || (await tx.assetAssignment.count({ where: { assetId: id } })) || (await tx.assetRecovery.count({ where: { assetId: id, companyId: session.companyId } })))
      throw new ApiError(409, "This asset has an issue history; dispose of it instead");
    await tx.asset.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ASSET_DELETED", entity: "Asset", entityId: id, meta: { name: asset.name, assetTag: asset.assetTag } }, tx);
  });
  return Response.json({ ok: true });
});

/** Issue, return, lost, repair, restock, dispose. */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { id } = await ctx.params;
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the asset action"));
  const d = parsed.data;
  const { session, scope, where } = await manageSession();
  const { companyId, sub } = session;
  const today = await companyDay(companyId);
  const result = await db.$transaction(async (tx) => {
    const asset = await lockAsset(tx, where, id);
    const open = await tx.assetAssignment.findFirst({ where: { assetId: id, returnedAt: null }, orderBy: { assignedAt: "desc" } });
    let recovery: Awaited<ReturnType<typeof proposeRecovery>> | null = null;
    let assignmentId: string | undefined;
    switch (d.action) {
      case "issue": {
        if (asset.status !== "IN_STOCK" || open) throw new ApiError(409, "Only an asset in stock can be issued");
        const code = d.employeeCode;
        const employee = await tx.employee.findFirst({
          where: { companyId, employeeCode: { in: [code, code.toUpperCase()] }, status: { in: ["ACTIVE", "ON_LEAVE"] }, AND: [await scopedEmployeeWhere(session, scope)] },
          select: { id: true, employeeCode: true },
        });
        if (!employee) throw new ApiError(404, "Active employee not found");
        if (d.dueBackOn && day(d.dueBackOn).getTime() < today.getTime()) throw new ApiError(400, "The due-back date cannot be in the past");
        const created = await tx.assetAssignment.create({
          data: { assetId: id, employeeId: employee.id, issuedById: sub, condition: d.condition, conditionAtIssue: d.condition, dueBackOn: d.dueBackOn ? day(d.dueBackOn) : null },
        });
        assignmentId = created.id;
        await tx.asset.update({ where: { id }, data: { status: "ASSIGNED", isAssigned: true, condition: d.condition } });
        await notifyEmployee(tx, companyId, employee.id, { type: "INFO", title: `Asset issued to you: ${asset.name}. Please acknowledge receipt`, link: "/assets" });
        break;
      }
      case "return": {
        if (asset.status !== "ASSIGNED" || !open) throw new ApiError(409, "This asset is not issued to anyone");
        assignmentId = open.id;
        await tx.assetAssignment.update({ where: { id: open.id }, data: { returnedAt: new Date(), conditionAtReturn: d.condition, returnAcceptedById: sub } });
        await tx.asset.update({ where: { id }, data: { status: d.condition === "DAMAGED" ? "IN_REPAIR" : "IN_STOCK", isAssigned: false, condition: d.condition } });
        if (d.condition === "DAMAGED" || (d.condition === "FAIR" && d.raiseRecovery)) {
          recovery = await proposeRecovery(tx, { companyId, actorUserId: sub, assignmentId: open.id, condition: d.condition, proposedAmount: d.proposedAmount, note: d.recoveryNote ?? d.note, today });
        }
        break;
      }
      case "lost": {
        if (asset.status === "DISPOSED" || asset.status === "LOST") throw new ApiError(409, `This asset is already ${asset.status.toLowerCase()}`);
        if (open) {
          assignmentId = open.id;
          await tx.assetAssignment.update({ where: { id: open.id }, data: { returnedAt: new Date(), conditionAtReturn: d.condition, returnAcceptedById: sub } });
        } else if (d.condition === "NOT_RETURNED") throw new ApiError(409, "This asset is not issued to anyone");
        await tx.asset.update({ where: { id }, data: { status: "LOST", isAssigned: false, condition: d.condition } });
        if (open)
          recovery = await proposeRecovery(tx, { companyId, actorUserId: sub, assignmentId: open.id, condition: d.condition, proposedAmount: d.proposedAmount, note: d.recoveryNote, reason: d.reason, today });
        break;
      }
      case "repair":
        if (asset.status !== "IN_STOCK") throw new ApiError(409, "Only an asset in stock can be sent for repair");
        await tx.asset.update({ where: { id }, data: { status: "IN_REPAIR" } });
        break;
      case "restock":
        if (asset.status !== "IN_REPAIR" && asset.status !== "LOST") throw new ApiError(409, "Only an asset in repair or a found lost asset can be restocked");
        await tx.asset.update({ where: { id }, data: { status: "IN_STOCK", isAssigned: false, condition: d.condition } });
        break;
      case "dispose":
        if (asset.status === "ASSIGNED" || open) throw new ApiError(409, "Take the asset back before disposing of it");
        if (asset.status === "DISPOSED") throw new ApiError(409, "This asset is already disposed");
        await tx.asset.update({ where: { id }, data: { status: "DISPOSED", isAssigned: false } });
        break;
    }
    await writeAudit({
      companyId, userId: sub, action: `ASSET_${d.action.toUpperCase()}`, entity: "Asset", entityId: id,
      meta: { from: asset.status, ...(assignmentId ? { assignmentId } : {}), ...("condition" in d ? { condition: d.condition } : {}), ...("reason" in d ? { reason: d.reason } : {}), ...("note" in d && d.note ? { note: d.note } : {}), ...(recovery?.recovery ? { recoveryId: recovery.recovery.id } : {}) },
    }, tx);
    return { assignmentId, recovery };
  });
  const r = result.recovery;
  return Response.json({
    ok: true,
    ...(result.assignmentId ? { assignmentId: result.assignmentId } : {}),
    ...(r ? {
      recovery: r.recovery ? { id: r.recovery.id, status: r.recovery.status, proposedAmount: Number(r.recovery.proposedAmount), approvalRequestId: r.recovery.approvalRequestId } : null,
      working: r.working,
    } : {}),
  });
});
