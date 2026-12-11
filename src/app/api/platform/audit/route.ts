import { db } from "@/lib/db";
import { handle } from "@/lib/api";
import { requirePlatformAdmin } from "@/lib/platform-auth";
export const GET = handle(async () => {
  await requirePlatformAdmin();
  const entries = await db.platformAuditLog.findMany({ take: 100, orderBy: { createdAt: "desc" }, select: { id: true, action: true, companyId: true, createdAt: true, admin: { select: { name: true, email: true } } } });
  return Response.json({ entries });
});
