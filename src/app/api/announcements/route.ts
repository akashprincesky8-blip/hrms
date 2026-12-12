import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { visibleAnnouncementsWhere, writeAudit } from "@/lib/audit";

/** Company announcements — shown on every employee's dashboard. */

export const GET = handle(async () => {
  const session = await requireAuth();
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
  audience: z.enum(["ALL", "DEPARTMENT"]).default("ALL"),
  departmentId: z.string().optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid announcement"));

  const d = parsed.data;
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
