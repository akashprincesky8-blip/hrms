import type { Prisma } from "@prisma/client";

/**
 * In-app notification helpers. Rows are written with the caller's client so
 * they commit (or roll back) with the change they announce; the push outbox
 * in src/lib/push.ts sends them after the request succeeds, with a generic
 * per-type text only.
 *
 * Types with a push text: TASK, ATTENDANCE, LEAVE, APPROVAL, PAYROLL.
 * Keep titles free of salary amounts: approvers include managers.
 */
export type NotificationInput = { title: string; body?: string | null; link?: string | null; type?: string };
type UserClient = Pick<Prisma.TransactionClient, "user">;
type NotifyClient = Pick<Prisma.TransactionClient, "user" | "notification">;

/**
 * Logins that may act on an employee's request: active ADMIN/HR users of the
 * company and, unless `managers: false`, the employee's own direct manager
 * when that manager's login has the MANAGER role (a manager's team is their
 * direct reports, see teamScope). Other managers are never included, and the
 * employee's own login is excluded (nobody approves their own request).
 * Without an employeeId only ADMIN/HR are returned.
 */
export async function approverUserIds(
  client: UserClient,
  companyId: string,
  employeeId?: string | null,
  options: { managers?: boolean } = {},
): Promise<string[]> {
  const withManager = (options.managers ?? true) && !!employeeId;
  const users = await client.user.findMany({
    where: {
      companyId,
      isActive: true,
      OR: [
        { role: { in: ["ADMIN", "HR"] } },
        ...(withManager
          ? [{ role: "MANAGER" as const, employee: { is: { companyId, reports: { some: { id: employeeId!, companyId } } } } }]
          : []),
      ],
    },
    select: { id: true, employee: { select: { id: true } } },
  });
  return users.filter((user) => !employeeId || user.employee?.id !== employeeId).map((user) => user.id);
}

export async function notifyUsers(client: Pick<Prisma.TransactionClient, "notification">, userIds: string[], input: NotificationInput) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return 0;
  const { count } = await client.notification.createMany({
    data: unique.map((userId) => ({ userId, title: input.title, body: input.body ?? null, link: input.link ?? null, type: input.type ?? "INFO" })),
  });
  return count;
}

/** Tell the people who can decide an employee's request that it is waiting. */
export async function notifyRequestApprovers(
  client: NotifyClient,
  companyId: string,
  employeeId: string,
  input: NotificationInput,
  options: { managers?: boolean } = {},
) {
  return notifyUsers(client, await approverUserIds(client, companyId, employeeId, options), input);
}

/** Tell an employee (through their active login, if any) about a decision. */
export async function notifyEmployee(client: NotifyClient, companyId: string, employeeId: string, input: NotificationInput) {
  const user = await client.user.findFirst({
    where: { companyId, isActive: true, employee: { is: { id: employeeId, companyId } } },
    select: { id: true },
  });
  return user ? notifyUsers(client, [user.id], input) : 0;
}

/** "Asha Rao" from an employee row; falls back when the name is blank. */
export function personName(employee: { firstName?: string | null; lastName?: string | null } | null | undefined) {
  return [employee?.firstName, employee?.lastName].filter(Boolean).join(" ").trim() || "An employee";
}
