import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { deviceHealth, deviceScopeWhere } from "@/lib/punch-log";

/**
 * Device health for HR/Admin: online / offline / never connected / disabled.
 * Offline = no heartbeat, punch or kiosk request within 2 × the device's
 * heartbeat interval. A face phone sends heartbeats while /clock is open.
 *
 * `last24h` counts the last day's punch logs by status; `recorded24h` counts
 * the applied ones (PROCESSED) by direction, i.e. check-ins and check-outs.
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "devices.manage", "PLANT");
  const devices = await db.punchDevice.findMany({
    where: await deviceScopeWhere(session, scope),
    select: {
      id: true, label: true, code: true, isActive: true, direction: true, deviceType: true, vendor: true, model: true,
      serialNo: true, ipAddress: true, heartbeatIntervalMin: true, lastHeartbeatAt: true, lastSeenAt: true,
      offlineAlertedAt: true, location: { select: { id: true, name: true } },
    },
    orderBy: { label: "asc" },
  });
  const ids = devices.map((d) => d.id);
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [last, recent] = ids.length
    ? await Promise.all([
      db.punchLog.groupBy({ by: ["deviceId"], where: { companyId: session.companyId, deviceId: { in: ids } }, _max: { receivedAt: true } }),
      db.punchLog.groupBy({ by: ["deviceId", "status", "direction"], where: { companyId: session.companyId, deviceId: { in: ids }, receivedAt: { gte: since } }, _count: { _all: true } }),
    ])
    : [[], []];
  const lastPunch = new Map(last.map((r) => [r.deviceId, r._max.receivedAt]));
  const now = new Date();
  return Response.json({
    now: now.toISOString(),
    devices: devices.map((d) => {
      const health = deviceHealth(d, lastPunch.get(d.id) ?? null, now);
      const counts: Record<string, number> = {};
      const recorded = { IN: 0, OUT: 0 };
      for (const r of recent) {
        if (r.deviceId !== d.id) continue;
        counts[r.status] = (counts[r.status] ?? 0) + r._count._all;
        if (r.status === "PROCESSED" && (r.direction === "IN" || r.direction === "OUT")) recorded[r.direction] += r._count._all;
      }
      return {
        ...d, location: d.location?.name ?? null, locationId: d.location?.id ?? null,
        status: health.status, lastActivityAt: health.lastActivityAt, lastPunchAt: lastPunch.get(d.id) ?? null, last24h: counts, recorded24h: recorded,
      };
    }),
  });
});
