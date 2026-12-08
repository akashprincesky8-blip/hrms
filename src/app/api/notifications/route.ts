import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

/** GET: the signed-in user's notifications, newest first. */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const unreadOnly = url.searchParams.get("unread") === "true";
  const notifications = await db.notification.findMany({
    where: { userId: session.sub, ...(unreadOnly ? { isRead: false } : {}) },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const unreadCount = unreadOnly ? notifications.length : await db.notification.count({ where: { userId: session.sub, isRead: false } });
  return Response.json({ notifications, unreadCount });
});

const patchSchema = z.object({
  id: z.string().min(1).optional(),
  all: z.boolean().optional(),
}).refine((v) => !!v.id !== !!v.all, "Provide exactly one of id or all");

/** PATCH: mark one of my notifications read, or all of them with { all: true }. */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth();
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid notification update");

  if (parsed.data.all) {
    const result = await db.notification.updateMany({
      where: { userId: session.sub, isRead: false },
      data: { isRead: true },
    });
    return Response.json({ updated: result.count });
  }

  const updated = await db.notification.updateMany({
    where: { id: parsed.data.id, userId: session.sub },
    data: { isRead: true },
  });
  if (updated.count === 0) return jsonError("Notification not found", 404);
  return Response.json({ updated: 1 });
});
