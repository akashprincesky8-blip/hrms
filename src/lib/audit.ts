import { Prisma } from "@prisma/client";
import { db } from "./db";
import { approverUserIds, notifyUsers } from "./notify";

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

/**
 * Notify the approvers of an employee's request or alert: ADMIN/HR of the
 * company plus that employee's own direct manager. Pass `employeeId` so the
 * right manager is included; without it only ADMIN/HR are notified (a
 * manager must never get alerts about people outside their team).
 */
export async function notifyApprovers(
  companyId: string,
  input: { title: string; body?: string; link?: string; type?: string; employeeId?: string | null },
  client: Pick<Prisma.TransactionClient, "user" | "notification"> = db,
) {
  const { employeeId, ...notification } = input;
  await notifyUsers(client, await approverUserIds(client, companyId, employeeId), notification);
}
