import { DEFAULT_LEAVE_TYPES } from "@/lib/leave";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { requirePlatformAdmin } from "@/lib/platform-auth";
import { DEFAULT_LATE_RULES, DEFAULT_OT_RULES, DEFAULT_PAYROLL_RULES } from "@/lib/rules";
import { MODULES, readModules } from "@/lib/modules";

const schema = z.object({
  name: z.string().trim().min(2).max(120), code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9-]+$/),
  adminEmail: z.string().trim().email().max(254), planId: z.string().min(1).optional().nullable(),
  trialDays: z.number().int().min(0).max(365), billingCycle: z.enum(["MONTHLY", "ANNUAL"]),
});
export const GET = handle(async () => {
  await requirePlatformAdmin();
  const organizations = await db.company.findMany({
    orderBy: { createdAt: "desc" }, take: 500,
    select: { id: true, name: true, code: true, createdAt: true, isSuspended: true, trialEndsAt: true, paidUntil: true, billingCycle: true, modulesJson: true,
      createdByPlatformAdmin: { select: { name: true, email: true } }, platformPlan: { select: { id: true, name: true } },
      users: { where: { role: "ADMIN" }, select: { id: true, email: true, isActive: true }, orderBy: { createdAt: "asc" } },
      _count: { select: { employees: true, users: true } },
    },
  });
  return Response.json({
    organizations: organizations.map((org) => ({ ...org, modules: readModules(org.modulesJson), modulesJson: undefined })),
    // The switches the console can offer, with their human labels.
    modules: Object.entries(MODULES).map(([key, label]) => ({ key, label })),
  });
});
export const POST = handle(async (req: Request) => {
  const actor = await requirePlatformAdmin();
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter a valid organization, code, administrator email and trial duration");
  const input = parsed.data;
  if (input.planId && !(await db.platformPlan.findFirst({ where: { id: input.planId, isActive: true }, select: { id: true } }))) return jsonError("Select an active plan");
  const temporaryPassword = `Aa1!${randomBytes(18).toString("base64url")}`;
  const hash = await bcrypt.hash(temporaryPassword, 12);
  const now = new Date();
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + input.trialDays));
  const result = await db.$transaction(async (tx) => {
    const company = await tx.company.create({ data: {
      name: input.name, code: input.code.toUpperCase(), createdByPlatformAdminId: actor.id, platformPlanId: input.planId || null,
      billingCycle: input.billingCycle, trialEndsAt: input.trialDays ? date : null,
      // Every module starts off; the platform administrator switches on what
      // this organization actually uses (e.g. labour providers).
      modulesJson: Object.fromEntries(Object.keys(MODULES).map((key) => [key, false])),
      settings: { create: { otRuleJson: DEFAULT_OT_RULES as unknown as Prisma.InputJsonObject, lateRuleJson: DEFAULT_LATE_RULES as unknown as Prisma.InputJsonObject, payrollJson: DEFAULT_PAYROLL_RULES as unknown as Prisma.InputJsonObject } },
    } });
    await tx.leaveType.createMany({ data: DEFAULT_LEAVE_TYPES.map((t) => ({ companyId: company.id, ...t })) });
    const user = await tx.user.create({ data: { companyId: company.id, email: input.adminEmail.toLowerCase(), passwordHash: hash, role: "ADMIN", mustChangePassword: true } });
    await tx.platformAuditLog.create({ data: { adminId: actor.id, companyId: company.id, action: "ORGANIZATION_CREATED", details: { code: company.code, adminEmail: user.email } } });
    return { id: company.id, name: company.name, adminEmail: user.email };
  });
  return Response.json({ organization: result, temporaryPassword }, { status: 201, headers: { "Cache-Control": "no-store" } });
});
