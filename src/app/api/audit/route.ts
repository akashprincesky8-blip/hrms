import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { parsePagination, paginationMeta } from "@/lib/validation";

/**
 * GET: this company's audit trail, newest first, for holders of
 * `audit.view` (default: ADMIN only; a company may grant it to other roles
 * in Settings > Permissions). The log is company-wide, so the permission is
 * on/off (COMPANY).
 * Supports ?entity=, ?action=, ?userId= filters plus page/pageSize.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "audit.view", "COMPANY");
  const url = new URL(req.url);
  const pagination = parsePagination(url, { defaultPageSize: 50, maxPageSize: 200 });
  if (!pagination) return jsonError("page and pageSize must be positive integers (pageSize ≤ 200)");

  const entity = url.searchParams.get("entity")?.trim() || undefined;
  const action = url.searchParams.get("action")?.trim() || undefined;
  const userId = url.searchParams.get("userId")?.trim() || undefined;
  const where = {
    companyId: session.companyId,
    ...(entity ? { entity } : {}),
    ...(action ? { action } : {}),
    ...(userId ? { userId } : {}),
  };

  const [rawLogs, total] = await Promise.all([
    db.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: pagination.skip,
      take: pagination.take,
    }),
    db.auditLog.count({ where }),
  ]);
  // AuditLog.userId has no relation, so resolve actor emails in one query.
  const userIds = [...new Set(rawLogs.map((log) => log.userId).filter((id): id is string => !!id))];
  const users = userIds.length
    ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, role: true } })
    : [];
  const userById = new Map(users.map((u) => [u.id, u]));
  const logs = rawLogs.map((log) => ({ ...log, user: log.userId ? userById.get(log.userId) ?? null : null }));
  return Response.json({ logs, pagination: paginationMeta(total, pagination.page, pagination.pageSize) });
});
