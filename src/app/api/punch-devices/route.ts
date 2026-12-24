import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { deviceScopeWhere } from "@/lib/punch-log";

/**
 * Office attendance devices (a shared phone/tablet on the front desk).
 *
 * Admin registers the device and receives a one-time secret `key`. The device
 * stores that key locally and sends it with every punch; only a hash is kept
 * on the server. A device is not an employee: it never holds a session, it
 * cannot read records, and it may only punch employees when the company's
 * presence policy allows it.
 *
 * Access is `attendance.devices.manage` (default ADMIN and HR, whole
 * company). Registering, changing or re-keying a device additionally stays
 * ADMIN-only, as before; a company can take the permission away from either
 * role. A PLANT grant lists only that plant's devices.
 */
/** Industrial-machine fields (all optional; see docs/DEVICES.md). */
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v ? v : v === undefined ? undefined : null));
const machineFields = {
  direction: z.enum(["IN", "OUT", "BOTH"]).optional(),
  deviceType: z.enum(["FACE_KIOSK", "BIOMETRIC_MACHINE", "RFID_READER", "PIN_TERMINAL"]).optional(),
  vendor: optionalText(80),
  model: optionalText(80),
  serialNo: optionalText(80),
  ipAddress: optionalText(45).refine((v) => !v || isIP(v) !== 0, "Enter a valid IPv4 or IPv6 address"),
  heartbeatIntervalMin: z.number().int().min(1).max(1440).optional(),
};

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    label: z.string().trim().min(2).max(80),
    code: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9_.-]+$/, "Use letters, digits, dot, dash or underscore"),
    locationId: z.string().min(1).nullable().optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    radius: z.number().int().min(10).max(5000).default(200),
    requireFace: z.boolean().default(true),
    allowBuddy: z.boolean().default(false),
    ...machineFields,
  }),
  z.object({
    action: z.literal("update"),
    id: z.string().min(1),
    label: z.string().trim().min(2).max(80).optional(),
    locationId: z.string().min(1).nullable().optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    radius: z.number().int().min(10).max(5000).optional(),
    requireFace: z.boolean().optional(),
    allowBuddy: z.boolean().optional(),
    isActive: z.boolean().optional(),
    ...machineFields,
  }),
  z.object({ action: z.literal("rotate"), id: z.string().min(1) }),
]);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const newKey = (code: string) => `pdev_${code.toLowerCase().replace(/[^a-z0-9]/g, "")}_${randomBytes(24).toString("base64url")}`;

/** A serial number, when given, identifies one machine within the company. */
async function assertSerialFree(companyId: string, serialNo: string | null | undefined, exceptId?: string) {
  if (!serialNo) return;
  const clash = await db.punchDevice.findFirst({
    where: { companyId, serialNo: { equals: serialNo, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw new ApiError(409, "Another device already has this serial number");
}

export const GET = handle(async () => {
  const session = await requireAuth();
  const { companyId } = session;
  const scope = await requirePermission(session, "attendance.devices.manage", "PLANT");
  // COMPANY keeps today's view (every device of the company); a PLANT grant
  // sees its plant(s) only.
  const rows = await db.punchDevice.findMany({
    where: scope === "COMPANY" ? { companyId } : await deviceScopeWhere(session, scope),
    select: {
      id: true, label: true, code: true, locationId: true, latitude: true, longitude: true, radius: true,
      requireFace: true, allowBuddy: true, isActive: true, lastSeenAt: true, createdAt: true,
      direction: true, deviceType: true, vendor: true, model: true, serialNo: true, ipAddress: true,
      heartbeatIntervalMin: true, lastHeartbeatAt: true,
      location: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  const attempts = await db.faceAttempt.groupBy({
    by: ["outcome"],
    where: { companyId, createdAt: { gte: new Date(Date.now() - 7 * 86400000) } },
    _count: { _all: true },
  });
  return Response.json({
    rows: rows.map((r) => ({ ...r, locationName: r.location?.name ?? null, location: undefined })),
    lastWeek: Object.fromEntries(attempts.map((a) => [a.outcome, a._count._all])),
    locations: (await db.location.findMany({ where: { companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } })),
  });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  await requirePermission(session, "attendance.devices.manage", "COMPANY");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(`Check the device details: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const d = parsed.data;
  if (d.action === "create") {
    const location = d.locationId
      ? await db.location.findFirst({ where: { id: d.locationId, companyId: session.companyId }, select: { id: true } })
      : null;
    if (d.locationId && !location) throw new ApiError(404, "Select a location of this company");
    if ((d.latitude == null) !== (d.longitude == null)) throw new ApiError(400, "Provide both device coordinates or neither");
    if (await db.punchDevice.count({ where: { companyId: session.companyId, code: d.code } })) throw new ApiError(409, "Device code already exists");
    await assertSerialFree(session.companyId, d.serialNo);
    const key = newKey(d.code);
    const device = await db.punchDevice.create({
      data: {
        companyId: session.companyId,
        label: d.label,
        code: d.code,
        keyHash: hash(key),
        locationId: location?.id ?? null,
        latitude: d.latitude ?? null,
        longitude: d.longitude ?? null,
        radius: d.radius,
        requireFace: d.requireFace,
        allowBuddy: d.allowBuddy,
        createdBy: session.sub,
        ...(d.direction ? { direction: d.direction } : {}),
        ...(d.deviceType ? { deviceType: d.deviceType } : {}),
        vendor: d.vendor ?? null,
        model: d.model ?? null,
        serialNo: d.serialNo ?? null,
        ipAddress: d.ipAddress ?? null,
        ...(d.heartbeatIntervalMin ? { heartbeatIntervalMin: d.heartbeatIntervalMin } : {}),
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PUNCH_DEVICE_CREATED", entity: "PunchDevice", entityId: device.id, meta: { code: d.code, requireFace: d.requireFace, deviceType: device.deviceType, direction: device.direction } });
    // The plaintext key is returned exactly once. The device stores it locally.
    return Response.json({ id: device.id, code: device.code, key });
  }
  const device = await db.punchDevice.findFirst({ where: { id: d.id, companyId: session.companyId } });
  if (!device) throw new ApiError(404, "Device not found");
  if (d.action === "rotate") {
    const key = newKey(device.code);
    await db.punchDevice.update({ where: { id: device.id }, data: { keyHash: hash(key) } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PUNCH_DEVICE_KEY_ROTATED", entity: "PunchDevice", entityId: device.id });
    return Response.json({ id: device.id, key });
  }
  if ((d.latitude === null) !== (d.longitude === null)) throw new ApiError(400, "Provide both device coordinates or neither");
  if (d.locationId) {
    const location = await db.location.findFirst({ where: { id: d.locationId, companyId: session.companyId }, select: { id: true } });
    if (!location) throw new ApiError(404, "Select a location of this company");
  }
  if (d.serialNo) await assertSerialFree(session.companyId, d.serialNo, device.id);
  const updated = await db.punchDevice.update({
    where: { id: device.id },
    data: {
      ...(d.label !== undefined ? { label: d.label } : {}),
      ...(d.locationId !== undefined ? { locationId: d.locationId } : {}),
      ...(d.latitude !== undefined ? { latitude: d.latitude } : {}),
      ...(d.longitude !== undefined ? { longitude: d.longitude } : {}),
      ...(d.radius !== undefined ? { radius: d.radius } : {}),
      ...(d.requireFace !== undefined ? { requireFace: d.requireFace } : {}),
      ...(d.allowBuddy !== undefined ? { allowBuddy: d.allowBuddy } : {}),
      ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
      ...(d.direction !== undefined ? { direction: d.direction } : {}),
      ...(d.deviceType !== undefined ? { deviceType: d.deviceType } : {}),
      ...(d.vendor !== undefined ? { vendor: d.vendor } : {}),
      ...(d.model !== undefined ? { model: d.model } : {}),
      ...(d.serialNo !== undefined ? { serialNo: d.serialNo } : {}),
      ...(d.ipAddress !== undefined ? { ipAddress: d.ipAddress } : {}),
      ...(d.heartbeatIntervalMin !== undefined ? { heartbeatIntervalMin: d.heartbeatIntervalMin } : {}),
    },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PUNCH_DEVICE_UPDATED", entity: "PunchDevice", entityId: device.id, meta: { active: updated.isActive, deviceType: updated.deviceType, direction: updated.direction } });
  return Response.json({ ok: true });
});
