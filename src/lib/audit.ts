import { Prisma } from "@prisma/client";
import { db } from "./db";

export async function writeAudit(input: {
  companyId?: string;
  userId?: string;
  action: string;
  entity: string;
  entityId?: string;
  meta?: Record<string, unknown>;
}, client: Pick<Prisma.TransactionClient, "auditLog"> = db) {
  return client.auditLog.create({
    data: {
      companyId: input.companyId,
      userId: input.userId,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      metaJson: input.meta as Prisma.InputJsonObject | undefined,
    },
  });
}

/**
 * Prisma filter for announcements visible to a viewer: ADMIN/HR see all,
 * everyone else sees company-wide posts plus posts scoped to their own
 * department. Department-scoped announcements must never leak company-wide.
 */
export async function visibleAnnouncementsWhere(companyId: string, employeeId: string | null, role: string) {
  if (role === "ADMIN" || role === "HR") return { companyId };
  const employee = employeeId
    ? await db.employee.findUnique({ where: { id: employeeId }, select: { departmentId: true } })
    : null;
  if (!employee?.departmentId) return { companyId, audience: "ALL" as const };
  return {
    companyId,
    OR: [{ audience: "ALL" as const }, { audience: "DEPARTMENT" as const, departmentId: employee.departmentId }],
  };
}

export async function notifyApprovers(companyId: string, input: { title: string; body?: string; link?: string; type?: string }, client: Pick<Prisma.TransactionClient, "user" | "notification"> = db) {
  const users = await client.user.findMany({
    where: { companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER"] } },
    select: { id: true },
  });
  if (!users.length) return;
  await client.notification.createMany({
    data: users.map((user) => ({ userId: user.id, ...input })),
  });
}
