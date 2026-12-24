import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { visibleAnnouncementsWhere, writeAudit } from "@/lib/audit";

/** Company announcements — shown on every employee's dashboard. */

export const GET = handle(async () => {
  // Staff only: labour-provider logins have their own portal and are not an announcement audience.
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const announcements = await db.announcement.findMany({
    where: await visibleAnnouncementsWhere(session.companyId, session.employeeId ?? null, session.role),
    orderBy: { publishedAt: "desc" },
    take: 20,
  });
  return Response.json({ announcements });
});

const createSchema = z.object({
  title: z.string().min(1).max(150),
  body: z.string().min(1).max(2000),
  // LOCATION exists in the enum but announcements have no location column
  // yet; it is refused explicitly below instead of being stored unscoped.
  audience: z.enum(["ALL", "DEPARTMENT", "LOCATION"]).default("ALL"),
  departmentId: z.string().optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid announcement"));

  const d = parsed.data;
  if (d.audience === "LOCATION") {
    return jsonError("Location-scoped announcements are not supported yet; post to everyone or to a department");
  }
  if (d.audience === "DEPARTMENT" && !d.departmentId) {
    return jsonError("Select a department for department-scoped announcements");
  }
  if (d.audience === "DEPARTMENT" && d.departmentId) {
    const department = await db.department.findFirst({ where: { id: d.departmentId, companyId: session.companyId } });
    if (!department) return jsonError("Department not found", 404);
  }

  const announcement = await db.$transaction(async (tx) => {
    const announcement = await tx.announcement.create({
    data: {
      companyId: session.companyId,
      title: d.title,
      body: d.body,
      audience: d.audience,
      departmentId: d.audience === "DEPARTMENT" ? d.departmentId : null,
      createdById: session.sub,
    },
  });
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "ANNOUNCEMENT_CREATED",
    entity: "Announcement", entityId: announcement.id, meta: { audience: d.audience },
  }, tx);

  // One in-app notification per member of the audience, in a single batched
  // insert. Marked as already pushed: the dashboard shows announcements, and
  // a company-wide burst must not queue ahead of approval pushes.
  const recipients = await tx.user.findMany({
    where: {
      companyId: session.companyId, isActive: true, id: { not: session.sub }, role: { not: "CONTRACTOR" },
      ...(d.audience === "DEPARTMENT" ? { employee: { is: { companyId: session.companyId, departmentId: d.departmentId } } } : {}),
    },
    select: { id: true },
  });
  if (recipients.length) {
    const pushedAt = new Date();
    await tx.notification.createMany({
      data: recipients.map((user) => ({ userId: user.id, title: `Announcement: ${d.title}`, link: "/dashboard", type: "INFO", pushedAt })),
    });
  }

    return announcement;
  });
  return Response.json({ announcement }, { status: 201 });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Announcement id is required");

  const existing = await db.announcement.findUnique({ where: { id } });
  if (!existing || existing.companyId !== session.companyId) {
    return jsonError("Announcement not found", 404);
  }

  await db.$transaction(async (tx) => {
    await tx.announcement.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ANNOUNCEMENT_DELETED", entity: "Announcement", entityId: id }, tx);
  });
  return Response.json({ ok: true });
});
