import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { deviceHealth } from "@/lib/punch-log";

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Scheduled offline check (bearer CRON_SECRET, like /api/tasks/reminders).
 * ADMIN/HR are notified once per outage: `offlineAlertedAt` is claimed
 * atomically, and cleared when the device is seen again (heartbeat, punch,
 * or this check finding it online). Devices that never connected are not
 * alerted. Only counts are returned.
 */
export const POST = handle(async (req) => {
  const secret = process.env.CRON_SECRET ?? "";
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError("Unauthorized", 401);
  const now = new Date();
  const devices = await db.punchDevice.findMany({
    where: { isActive: true, company: { isSuspended: false } },
    select: { id: true, companyId: true, code: true, label: true, isActive: true, heartbeatIntervalMin: true, lastHeartbeatAt: true, lastSeenAt: true, offlineAlertedAt: true },
    take: 5000,
  });
  const last = devices.length
    ? await db.punchLog.groupBy({ by: ["deviceId"], where: { deviceId: { in: devices.map((d) => d.id) } }, _max: { receivedAt: true } })
    : [];
  const lastPunch = new Map(last.map((r) => [r.deviceId, r._max.receivedAt]));
  let alerted = 0;
  let recovered = 0;
  for (const device of devices) {
    const health = deviceHealth(device, lastPunch.get(device.id) ?? null, now);
    if (health.status === "online" && device.offlineAlertedAt) {
      const cleared = await db.punchDevice.updateMany({ where: { id: device.id, offlineAlertedAt: { not: null } }, data: { offlineAlertedAt: null } });
      recovered += cleared.count;
      continue;
    }
    if (health.status !== "offline" || device.offlineAlertedAt) continue;
    await db.$transaction(async (tx) => {
      const claimed = await tx.punchDevice.updateMany({ where: { id: device.id, offlineAlertedAt: null }, data: { offlineAlertedAt: now } });
      if (!claimed.count) return;
      const users = await tx.user.findMany({ where: { companyId: device.companyId, isActive: true, role: { in: ["ADMIN", "HR"] } }, select: { id: true } });
      const since = health.lastActivityAt ? health.lastActivityAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "unknown";
      if (users.length) {
        await tx.notification.createMany({
          data: users.map((u) => ({
            userId: u.id, type: "ATTENDANCE", link: "/attendance/devices",
            title: `Attendance device offline: ${device.label}`,
            body: `${device.code} has not sent a heartbeat or punch since ${since}. Punches made on it may be missing until it reconnects.`,
          })),
        });
      }
      await writeAudit({ companyId: device.companyId, action: "PUNCH_DEVICE_OFFLINE_ALERT", entity: "PunchDevice", entityId: device.id, meta: { lastActivityAt: health.lastActivityAt?.toISOString() ?? null, notified: users.length } }, tx);
      alerted++;
    });
  }
  return Response.json({ checked: devices.length, alerted, recovered });
});
