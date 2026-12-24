import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  ApiError,
  handle,
  jsonError,
  requireAuth,
  issueMessage,
} from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { parsePagination, paginationMeta } from "@/lib/validation";
import { requirePermission } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";

/**
 * Users of the company (users.manage: administrators by default). A
 * non-administrator granted users.manage cannot hand out or change
 * administrator access, cannot change their own account, and must not be
 * limited to some plants (logins span the whole company).
 */
async function usersSession() {
  const session = await requireAuth();
  await requirePermission(session, "users.manage", "COMPANY");
  if (session.role !== "ADMIN") await assertCompanyWide(session, "Managing users");
  return session;
}

export const GET = handle(async (req: Request) => {
  const session = await usersSession();
  const url = new URL(req.url);
  const pagination = parsePagination(url, {
    defaultPageSize: 200,
    maxPageSize: 500,
  });
  if (!pagination)
    return jsonError(
      "page and pageSize must be positive integers (pageSize ≤ 500)",
    );
  const where = { companyId: session.companyId };
  const [users, total] = await Promise.all([
    db.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        employee: {
          select: { firstName: true, lastName: true, employeeCode: true },
        },
      },
      orderBy: { email: "asc" },
      skip: pagination.skip,
      take: pagination.take,
    }),
    db.user.count({ where }),
  ]);
  return Response.json({
    users,
    pagination: paginationMeta(total, pagination.page, pagination.pageSize),
  });
});

const patchSchema = z
  .object({
    userId: z.string().min(1),
    role: z.enum(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]).optional(),
    isActive: z.boolean().optional(),
    resetPassword: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.role !== undefined ||
      value.isActive !== undefined ||
      value.resetPassword,
    "No change supplied",
  );

export const PATCH = handle(async (req: Request) => {
  const session = await usersSession();
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return jsonError(issueMessage(parsed.error, "Invalid user update"));
  const input = parsed.data;

  const temporaryPassword = input.resetPassword
    ? `Np!${randomBytes(9).toString("base64url")}`
    : undefined;
  const passwordHash = temporaryPassword
    ? await bcrypt.hash(temporaryPassword, 12)
    : undefined;
  const revokeSessions = !!passwordHash || input.isActive === false;
  const user = await db.$transaction(async (tx) => {
    // Serialize membership changes per tenant. READ COMMITTED gives the next
    // holder a fresh snapshot after waiting for the previous update to commit.
    await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${session.companyId} FOR UPDATE`;
    const target = await tx.user.findFirst({
      where: { id: input.userId, companyId: session.companyId },
    });
    if (!target) throw new ApiError(404, "User not found");
    // A provider login is tied to its contractor record; turning it into a
    // staff role would hand that outside party HRMS access.
    if (target.role === "CONTRACTOR" && input.role) throw new ApiError(400, "Labour provider logins keep their role; manage them under Contractors");
    if (session.role !== "ADMIN") {
      if (target.id === session.sub) throw new ApiError(403, "Ask an administrator to change your own login");
      if (target.role === "ADMIN" || input.role === "ADMIN") throw new ApiError(403, "Only an administrator can grant or change administrator access");
    }
    if (
      target.id === session.sub &&
      (input.isActive === false || (input.role && input.role !== "ADMIN"))
    ) {
      throw new ApiError(
        400,
        "You cannot remove your own administrator access",
      );
    }
    if (
      target.role === "ADMIN" &&
      (input.isActive === false || (input.role && input.role !== "ADMIN"))
    ) {
      const admins = await tx.user.count({
        where: { companyId: session.companyId, role: "ADMIN", isActive: true },
      });
      if (admins <= 1)
        throw new ApiError(
          400,
          "At least one active administrator is required",
        );
    }

    const user = await tx.user.update({
      where: { id: target.id },
      data: {
        ...(input.role ? { role: input.role } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
        // Password resets and deactivation revoke outstanding sessions.
        ...(revokeSessions ? { tokenVersion: { increment: 1 } } : {}),
      },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
      },
    });
    await writeAudit(
      {
        companyId: session.companyId,
        userId: session.sub,
        action: "USER_UPDATED",
        entity: "User",
        entityId: user.id,
        meta: {
          role: input.role,
          isActive: input.isActive,
          passwordReset: !!passwordHash,
        },
      },
      tx,
    );
    return user;
  });
  return Response.json({ user, temporaryPassword });
});
