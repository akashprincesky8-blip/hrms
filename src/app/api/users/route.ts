import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";

export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN"]);
  const users = await db.user.findMany({
    where: { companyId: session.companyId },
    select: {
      id: true, email: true, role: true, isActive: true, mustChangePassword: true, lastLoginAt: true,
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
    },
    orderBy: { email: "asc" },
  });
  return Response.json({ users });
});

const patchSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]).optional(),
  isActive: z.boolean().optional(),
  resetPassword: z.boolean().optional(),
}).refine((value) => value.role !== undefined || value.isActive !== undefined || value.resetPassword, "No change supplied");

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message || "Invalid user update");
  const input = parsed.data;

  const target = await db.user.findFirst({ where: { id: input.userId, companyId: session.companyId } });
  if (!target) return jsonError("User not found", 404);
  if (target.id === session.sub && (input.isActive === false || (input.role && input.role !== "ADMIN"))) {
    return jsonError("You cannot remove your own administrator access");
  }
  if (target.role === "ADMIN" && (input.isActive === false || (input.role && input.role !== "ADMIN"))) {
    const admins = await db.user.count({ where: { companyId: session.companyId, role: "ADMIN", isActive: true } });
    if (admins <= 1) return jsonError("At least one active administrator is required");
  }

  const temporaryPassword = input.resetPassword ? `Np!${randomBytes(9).toString("base64url")}` : undefined;
  const passwordHash = temporaryPassword ? await bcrypt.hash(temporaryPassword, 12) : undefined;
  const user = await db.user.update({
    where: { id: target.id },
    data: {
      ...(input.role ? { role: input.role } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
    },
    select: { id: true, email: true, role: true, isActive: true, mustChangePassword: true },
  });
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "USER_UPDATED", entity: "User", entityId: user.id,
    meta: { role: input.role, isActive: input.isActive, passwordReset: !!passwordHash },
  });
  return Response.json({ user, temporaryPassword });
});
