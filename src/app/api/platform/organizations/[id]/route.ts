import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { requirePlatformAdmin } from "@/lib/platform-auth";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { clearModuleCache, isModuleKey, mergeModules } from "@/lib/modules";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set-plan"), planId: z.string().min(1).nullable(), billingCycle: z.enum(["MONTHLY", "ANNUAL"]) }),
  z.object({ action: z.literal("set-suspended"), suspended: z.boolean() }),
  z.object({ action: z.literal("extend-trial"), days: z.number().int().min(1).max(365) }),
  z.object({ action: z.literal("mark-paid"), paidUntil: dateOnlySchema }),
  z.object({ action: z.literal("reset-admin"), userId: z.string().min(1) }),
  // Module switches: which parts of the product this organization may use.
  z.object({ action: z.literal("set-modules"), modules: z.record(z.string(), z.boolean()) }),
]);
type Ctx = { params: Promise<{ id: string }> };
export const PATCH = handle<Ctx>(async (req, context) => {
  const actor = await requirePlatformAdmin();
  const { id } = await context.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid organization action");
  const action = parsed.data;
  const company = await db.company.findUnique({ where: { id }, select: { id: true, trialEndsAt: true, modulesJson: true } });
  if (action.action === "set-modules" && Object.keys(action.modules).some((key) => !isModuleKey(key))) {
    return jsonError("Unknown module");
  }
  if (!company) return jsonError("Organization not found", 404);
  if (action.action === "set-plan" && action.planId && !(await db.platformPlan.findFirst({ where: { id: action.planId, isActive: true }, select: { id: true } }))) return jsonError("Select an active plan");
  if (action.action === "reset-admin") {
    const user = await db.user.findFirst({ where: { id: action.userId, companyId: id, role: "ADMIN" }, select: { id: true } });
    if (!user) return jsonError("Organization admin not found", 404);
    const temporaryPassword = `Aa1!${randomBytes(18).toString("base64url")}`;
    const hash = await bcrypt.hash(temporaryPassword, 12);
    await db.$transaction(async tx => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash: hash, mustChangePassword: true, tokenVersion: { increment: 1 } } });
      await tx.platformAuditLog.create({ data: { adminId: actor.id, companyId: id, action: "ADMIN_PASSWORD_RESET", details: { userId: user.id } } });
    });
    return Response.json({ temporaryPassword }, { headers: { "Cache-Control": "no-store" } });
  }
  await db.$transaction(async tx => {
    if (action.action === "set-suspended") {
      await tx.company.update({ where: { id }, data: { isSuspended: action.suspended } });
      if (action.suspended) await tx.user.updateMany({ where: { companyId: id }, data: { tokenVersion: { increment: 1 } } });
    } else if (action.action === "set-plan") {
      await tx.company.update({ where: { id }, data: { platformPlanId: action.planId, billingCycle: action.billingCycle } });
    } else if (action.action === "extend-trial") {
      const now = new Date(), today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      // Lock the company before calculating so concurrent extensions do not overwrite each other.
      await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${id} FOR UPDATE`;
      const current = await tx.company.findUniqueOrThrow({ where: { id }, select: { trialEndsAt: true } });
      const base = current.trialEndsAt && current.trialEndsAt > today ? current.trialEndsAt : today;
      await tx.company.update({ where: { id }, data: { trialEndsAt: new Date(base.getTime() + action.days * 86400000) } });
    } else if (action.action === "set-modules") {
      const modules = mergeModules(company!.modulesJson, action.modules);
      await tx.company.update({ where: { id }, data: { modulesJson: modules } });
      // Switching a module off removes the login it granted, so a labour
      // provider cannot keep a portal at a company that no longer buys it.
      if (action.modules.contractors === false) {
        const accounts = await tx.contractor.findMany({ where: { companyId: id, userId: { not: null } }, select: { userId: true } });
        const userIds = accounts.flatMap((a) => (a.userId ? [a.userId] : []));
        if (userIds.length) {
          await tx.contractor.updateMany({ where: { companyId: id }, data: { userId: null } });
          await tx.user.updateMany({ where: { id: { in: userIds }, companyId: id, role: "CONTRACTOR" }, data: { isActive: false, tokenVersion: { increment: 1 } } });
        }
      }
    } else if (action.action === "mark-paid") {
      await tx.company.update({ where: { id }, data: { paidUntil: parseDateOnly(action.paidUntil)! } });
    }
    await tx.platformAuditLog.create({ data: { adminId: actor.id, companyId: id, action: action.action.toUpperCase().replaceAll("-", "_"), details: action } });
  });
  if (action.action === "set-modules") clearModuleCache(id);
  return Response.json({ ok: true });
});
