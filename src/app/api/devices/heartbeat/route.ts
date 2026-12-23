import { handle } from "@/lib/api";
import { authenticateDevice } from "@/lib/kiosk";
import { markDeviceAlive } from "@/lib/punch-log";

/**
 * Device heartbeat (device key in `x-device-key`, empty body). Any device
 * type may call it. A device that stops calling (and stops punching) for
 * twice its heartbeat interval is reported offline; see /api/devices/health.
 */
export const POST = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const now = new Date();
  await markDeviceAlive(device.id, now);
  return Response.json({ ok: true, device: device.code, serverTime: now.toISOString(), heartbeatIntervalMin: device.heartbeatIntervalMin });
});
