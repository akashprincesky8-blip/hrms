import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { assertCompanyWide, lockPlants } from "@/lib/plant-scope";
import { requirePermission } from "@/lib/permissions";

/** plants.access.manage (administrators by default); a plant-limited user cannot widen access. */
async function accessSession() {
  const session = await requireAuth();
  await requirePermission(session, "plants.access.manage", "COMPANY");
  if (session.role !== "ADMIN") await assertCompanyWide(session, "Assigning plants");
  return session;
}

/**
 * Per-user plant access (plants.access.manage; administrators by default).
 *
 * `GET` → every user of the company with the plants they are limited to
 *        (`?userId=` for one user). An empty list means "all plants".
 * `PUT` `{userId, locationIds}` → replace that user's plants. An empty list
 *        removes the limit. Administrators are never limited and labour
 *        provider logins are scoped by their contractor, so both are refused.
 */

export const GET = handle(async (req: Request) => {
  const session = await accessSession();
  const userId = new URL(req.url).searchParams.get("userId") || undefined;
  const users = await db.user.findMany({
    where: { companyId: session.companyId, ...(userId ? { id: userId } : {}) },
    select: {
      id: true, email: true, role: true, isActive: true,
      employee: { select: { firstName: true, lastName: true, employeeCode: true, locationId: true } },
      plantAccess: { where: { location: { companyId: session.companyId } }, select: { locationId: true } },
    },
    orderBy: { email: "asc" },
    take: 2000,
  });
  if (userId && !users.length) return jsonError("User not found", 404);
  return Response.json({
    users: users.map(({ plantAccess, ...user }) => ({
      ...user,
      locationIds: plantAccess.map((row) => row.locationId),
      // ADMIN rows are ignored by plant scoping; CONTRACTOR is scoped by provider.
      limitable: user.role !== "ADMIN" && user.role !== "CONTRACTOR",
    })),
  });
});

const putSchema = z.object({
  userId: z.string().min(1),
  locationIds: z.array(z.string().min(1)).max(500),
});

export const PUT = handle(async (req: Request) => {
  const session = await accessSession();
  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose a user and plants"));
  const locationIds = [...new Set(parsed.data.locationIds)];
  const result = await db.$transaction(async (tx) => {
    await lockPlants(tx, session.companyId);
    const target = await tx.user.findFirst({ where: { id: parsed.data.userId, companyId: session.companyId }, select: { id: true, role: true, email: true } });
    if (!target) throw new ApiError(404, "User not found");
    if (session.role !== "ADMIN" && target.id === session.sub) throw new ApiError(403, "Ask an administrator to change your own plant access");
    if (target.role === "ADMIN") throw new ApiError(400, "Administrators always see every plant; change the role first to limit this user");
    if (target.role === "CONTRACTOR") throw new ApiError(400, "Labour provider logins only see their own workers; plant access does not apply");
    if (locationIds.length) {
      const found = await tx.location.count({ where: { id: { in: locationIds }, companyId: session.companyId } });
      if (found !== locationIds.length) throw new ApiError(400, "One or more plants do not belong to this company");
    }
    const before = (await tx.userPlantAccess.findMany({ where: { userId: target.id }, select: { locationId: true } })).map((row) => row.locationId).sort();
    await tx.userPlantAccess.deleteMany({ where: { userId: target.id, locationId: { notIn: locationIds } } });
    const toAdd = locationIds.filter((id) => !before.includes(id));
    if (toAdd.length) await tx.userPlantAccess.createMany({ data: toAdd.map((locationId) => ({ userId: target.id, locationId })), skipDuplicates: true });
    const after = [...locationIds].sort();
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "USER_PLANT_ACCESS_UPDATED", entity: "User", entityId: target.id, meta: { email: target.email, before, after } }, tx);
    return { userId: target.id, locationIds: after };
  });
  return Response.json(result);
});
