import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";

/**
 * Work locations (plants, offices, stores). Employees are assigned to one;
 * when "Reject punches outside an assigned location geo-fence" is on, the
 * mobile check-in must be within `geoFenceRadiusM` of these coordinates.
 * Coordinates are visible to ADMIN/HR only.
 */

const bodySchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    address: z.string().trim().max(300).optional().nullable(),
    geoLat: z.number().min(-90).max(90).optional().nullable(),
    geoLng: z.number().min(-180).max(180).optional().nullable(),
    geoFenceRadiusM: z.number().int().min(25).max(5000).default(200),
  })
  .refine((d) => (d.geoLat == null) === (d.geoLng == null), { message: "Latitude and longitude must be given together", path: ["geoLng"] });

const patchSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    address: z.string().trim().max(300).optional().nullable(),
    geoLat: z.number().min(-90).max(90).optional().nullable(),
    geoLng: z.number().min(-180).max(180).optional().nullable(),
    geoFenceRadiusM: z.number().int().min(25).max(5000).optional(),
  })
  .refine((d) => (d.geoLat === undefined) === (d.geoLng === undefined) && (d.geoLat === null) === (d.geoLng === null), { message: "Latitude and longitude must be given together", path: ["geoLng"] });

export const GET = handle(async () => {
  const session = await requireAuth();
  const canSeeCoords = ["ADMIN", "HR"].includes(session.role);
  const locations = await db.location.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { employees: true } } },
    orderBy: { name: "asc" },
    take: 500,
  });
  return Response.json({
    locations: locations.map(({ _count, geoLat, geoLng, ...rest }) => ({
      ...rest,
      employeeCount: _count.employees,
      hasGeoFence: geoLat != null && geoLng != null,
      ...(canSeeCoords ? { geoLat, geoLng } : {}),
    })),
  });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid location"));
  const d = parsed.data;
  const exists = await db.location.findUnique({ where: { companyId_name: { companyId: session.companyId, name: d.name } } });
  if (exists) return jsonError("A location with this name already exists", 409);
  const location = await db.$transaction(async (tx) => {
    const location = await tx.location.create({
      data: { companyId: session.companyId, name: d.name, address: d.address || null, geoLat: d.geoLat ?? null, geoLng: d.geoLng ?? null, geoFenceRadiusM: d.geoFenceRadiusM },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_CREATED", entity: "Location", entityId: location.id, meta: { name: d.name, geoFence: d.geoLat != null } }, tx);
    return location;
  });
  return Response.json({ location }, { status: 201 });
});

async function findOwn(companyId: string, id: string | null) {
  if (!id) return null;
  const location = await db.location.findUnique({ where: { id }, include: { _count: { select: { employees: true } } } });
  return location && location.companyId === companyId ? location : null;
}

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Location not found", 404);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid location"));
  const d = parsed.data;
  if (d.name && d.name !== existing.name) {
    const clash = await db.location.findUnique({ where: { companyId_name: { companyId: session.companyId, name: d.name } } });
    if (clash) return jsonError("A location with this name already exists", 409);
  }
  const location = await db.$transaction(async (tx) => {
    const location = await tx.location.update({
      where: { id: existing.id },
      data: {
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.address !== undefined ? { address: d.address || null } : {}),
        ...(d.geoLat !== undefined ? { geoLat: d.geoLat, geoLng: d.geoLng } : {}),
        ...(d.geoFenceRadiusM !== undefined ? { geoFenceRadiusM: d.geoFenceRadiusM } : {}),
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_UPDATED", entity: "Location", entityId: location.id, meta: { fields: Object.keys(d) } }, tx);
    return location;
  });
  return Response.json({ location });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Location not found", 404);
  if (existing._count.employees > 0) {
    return jsonError(`${existing._count.employees} employee(s) are assigned to ${existing.name}; move them to another location first`, 409);
  }
  await db.$transaction(async (tx) => {
    await tx.location.delete({ where: { id: existing.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_DELETED", entity: "Location", entityId: existing.id, meta: { name: existing.name } }, tx);
  });
  return Response.json({ ok: true });
});
