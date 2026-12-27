import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { envReviewerIds, storedReviewerIds } from "@/lib/compliance-reviewers";
import { notifyUsers } from "@/lib/notify";

/**
 * Compliance reviewers: the administrators who may approve compensation
 * schedules (PF/ESI/PT terms) proposed by HR.
 *
 * `GET` → every active administrator, with `selected` (designated here) and
 *        `fromEnv` (listed in COMPLIANCE_REVIEWERS on the server).
 * `PUT` `{ userIds }` → replace the designated list. ADMIN with permissions.manage.
 *        An administrator cannot add themselves: another administrator must
 *        designate them (removing yourself, or keeping yourself, is allowed).
 *        Every other active administrator is told about the change.
 */
async function admins(companyId: string) {
  const [users, stored] = await Promise.all([
    db.user.findMany({
      where: { companyId, role: "ADMIN", isActive: true },
      select: { id: true, email: true, employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
      orderBy: { email: "asc" },
    }),
    storedReviewerIds(companyId),
  ]);
  const env = envReviewerIds();
  return users.map((u) => ({
    id: u.id, email: u.email,
    name: u.employee ? `${u.employee.firstName} ${u.employee.lastName}`.trim() : u.email,
    employeeCode: u.employee?.employeeCode ?? null,
    selected: stored.includes(u.id), fromEnv: env.includes(u.id),
  }));
}

export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN"]);
  await requirePermission(session, "permissions.manage");
  return Response.json({ admins: await admins(session.companyId), self: session.sub });
});

const putSchema = z.object({ userIds: z.array(z.string().min(1).max(64)).max(50) });

export const PUT = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  await requirePermission(session, "permissions.manage");
  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose the reviewers"));
  const ids = [...new Set(parsed.data.userIds)];
  const valid = await db.user.count({ where: { id: { in: ids }, companyId: session.companyId, role: "ADMIN", isActive: true } });
  if (valid !== ids.length) return jsonError("Only active administrators of this company can be compliance reviewers");
  const settings = await db.companySettings.findUnique({ where: { companyId: session.companyId }, select: { id: true } });
  if (!settings) return jsonError("Save the company settings first", 409);
  const before = await storedReviewerIds(session.companyId);
  if (ids.includes(session.sub) && !before.includes(session.sub)) {
    return jsonError("Another administrator must designate you as a compliance reviewer", 403);
  }
  const added = ids.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !ids.includes(id));
  if (added.length || removed.length) {
    await db.$transaction(async (tx) => {
      await tx.companySettings.update({ where: { companyId: session.companyId }, data: { complianceReviewerIds: ids } });
      const others = await tx.user.findMany({
        where: { companyId: session.companyId, role: "ADMIN", isActive: true, id: { not: session.sub } },
        select: { id: true },
      });
      await notifyUsers(tx, others.map((u) => u.id), {
        title: "Compliance reviewers changed",
        body: `${added.length} added, ${removed.length} removed. Check Settings → Permissions.`,
        link: "/settings/permissions#compliance-reviewers",
        type: "APPROVAL",
      });
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "COMPLIANCE_REVIEWERS_UPDATED", entity: "CompanySettings", entityId: settings.id, meta: { before, after: ids } });
  }
  return Response.json({ admins: await admins(session.companyId), self: session.sub });
});
