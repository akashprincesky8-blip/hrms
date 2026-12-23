import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { DATE_ONLY_RE } from "@/lib/utils";
import {
  VEHICLE_EARLY_HOURS, VEHICLE_PURPOSES, VEHICLE_TYPES, VEHICLE_VALID_HOURS, companyClock, createVehiclePass, deskAccess, deskCovers,
  expireVehiclePasses, materialSchema, vehiclePassViews,
} from "@/lib/gate";
import "@/lib/handlers/vehicle-pass";

/**
 * Vehicle passes.
 *
 * GET ?view=mine (default)  passes I requested
 * GET ?view=desk&date=&locationId=  the desk's day: vehicles whose entry window
 *     touches the day, vehicles inside now, vehicles that left that day
 * POST  request (gate.visitors.invite) or a vehicle at the gate (gate.security)
 */

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const url = new URL(req.url);
  const view = url.searchParams.get("view") || "mine";
  const desk = await deskAccess(session);
  await expireVehiclePasses(db, session.companyId);

  if (view === "desk") {
    if (!desk) return jsonError("You do not have permission for this action", 403);
    const date = url.searchParams.get("date") || undefined;
    if (date && !DATE_ONLY_RE.test(date)) return jsonError("Date must be in YYYY-MM-DD format");
    const locationId = url.searchParams.get("locationId") || "";
    if (locationId && !deskCovers(desk, locationId)) return jsonError("Plant not found", 404);
    const clock = await companyClock(session.companyId, db, new Date(), date);
    const plants = locationId ? [locationId] : desk.plants;
    const rows = await db.vehiclePass.findMany({
      where: {
        companyId: session.companyId,
        ...(plants ? { locationId: { in: plants } } : {}),
        OR: [
          { status: "CHECKED_IN" },
          { expectedAt: { gte: new Date(clock.dayStart.getTime() - VEHICLE_VALID_HOURS * 3600_000), lt: new Date(clock.dayEnd.getTime() + VEHICLE_EARLY_HOURS * 3600_000) } },
          { outAt: { gte: clock.dayStart, lt: clock.dayEnd } },
        ],
      },
      orderBy: { expectedAt: "asc" }, take: 500,
    });
    return Response.json({ date: clock.day, passes: await vehiclePassViews(db, session, desk, rows) });
  }

  const rows = await db.vehiclePass.findMany({ where: { companyId: session.companyId, createdById: session.sub }, orderBy: { createdAt: "desc" }, take: 200 });
  return Response.json({ passes: await vehiclePassViews(db, session, desk, rows) });
});

const schema = z.object({
  locationId: z.string().min(1).max(64),
  vehicleNo: z.string().trim().min(4).max(20),
  vehicleType: z.enum(VEHICLE_TYPES),
  driverName: z.string().trim().min(2).max(120),
  driverPhone: z.string().trim().max(20).optional().transform((v) => v || undefined),
  transporter: z.string().trim().max(150).optional().transform((v) => v || undefined),
  purpose: z.enum(VEHICLE_PURPOSES),
  material: materialSchema,
  expectedAt: z.string().datetime({ offset: true }).transform((value) => new Date(value)).optional(),
  walkIn: z.boolean().default(false),
  approveNow: z.boolean().default(false),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the vehicle details"));
  const d = parsed.data;
  const desk = await deskAccess(session);
  if (d.walkIn) {
    if (!deskCovers(desk, d.locationId)) return jsonError("You do not run the security desk of this plant", 403);
  } else {
    if ((await permissionScope(session, "gate.visitors.invite")) === "NONE") return jsonError("You do not have permission for this action", 403);
    if (!d.expectedAt) return jsonError("Choose when the vehicle is expected");
    const plantIds = await plantIdsFor(session);
    if (plantIds && !plantIds.includes(d.locationId)) return jsonError("Plant not found", 404);
  }
  if (d.approveNow && !d.walkIn) return jsonError("Only a vehicle at the gate can be approved on the spot");
  const now = new Date();
  const pass = await db.$transaction((tx) => createVehiclePass(tx, session, { ...d, expectedAt: d.expectedAt ?? now }, now));
  return Response.json({ pass: (await vehiclePassViews(db, session, desk, [pass], now))[0] }, { status: 201 });
});
