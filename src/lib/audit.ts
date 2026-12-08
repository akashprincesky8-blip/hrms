import { Prisma } from "@prisma/client";
import { db } from "./db";

export async function writeAudit(input: {
  companyId?: string;
  userId?: string;
  action: string;
  entity: string;
  entityId?: string;
  meta?: Record<string, unknown>;
}) {
  return db.auditLog.create({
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

export async function notifyApprovers(companyId: string, input: { title: string; body?: string; link?: string; type?: string }) {
  const users = await db.user.findMany({
    where: { companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER"] } },
    select: { id: true },
  });
  if (!users.length) return;
  await db.notification.createMany({
    data: users.map((user) => ({ userId: user.id, ...input })),
  });
}
