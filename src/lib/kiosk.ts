/**
 * Shared-office-device (kiosk) authentication helpers.
 *
 * A kiosk authenticates with its own device key — never a user session — so a
 * colleague without a smartphone (or without logging in) can still punch. All
 * device-scoped proofs are HMACs over the server session secret, are bound to
 * one device + one company, and expire within seconds.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { db } from "./db";
import { ApiError } from "./errors";
import { clientIp } from "./ratelimit";
import { sharedRateLimit } from "./ratelimit-server";
import { sessionSecret } from "./session-secret";

const DEVICE_RATE_LIMIT = 240;

/** Resolve the calling device from `x-device-key`, with a per-IP budget. */
export async function authenticateDevice(req: Request) {
  const key = req.headers.get("x-device-key") ?? "";
  // Postgres-backed like every other production throttle, so the budget holds
  // across replicas and restarts instead of being per-process.
  const limit = await sharedRateLimit(`kiosk:${clientIp(req)}:${key.slice(0, 12)}`, DEVICE_RATE_LIMIT, 60_000);
  if (!limit.allowed) throw new ApiError(429, "Too many requests from this device. Wait a minute.");
  if (!key.startsWith("pdev_")) throw new ApiError(401, "Device key missing");
  const keyHash = createHash("sha256").update(key).digest("hex");
  const device = await db.punchDevice.findFirst({ where: { keyHash, isActive: true } });
  if (!device) throw new ApiError(401, "This office device is not registered or was disabled");
  return device;
}

export function hashDeviceKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

/** Short-lived proof that this device identified this employee. */
export function signIdentity(payload: { deviceId: string; companyId: string; employeeId: string; exp: number }) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", sessionSecret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyIdentity(token: string, deviceId: string, companyId: string) {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", sessionSecret()).update(body).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      deviceId: string;
      companyId: string;
      employeeId: string;
      exp: number;
    };
    if (payload.deviceId !== deviceId || payload.companyId !== companyId || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Secret proving a supervisor/HR/Manager verified a coworker's punch on this
 * device. It is bound to the device, the operator and the target employee, so
 * it can be used for exactly that one punch.
 */
export function buddySecret(deviceId: string, operatorUserId: string, targetEmployeeId: string) {
  return createHmac("sha256", sessionSecret())
    .update(`buddy:${deviceId}:${operatorUserId}:${targetEmployeeId}`)
    .digest("base64url");
}

export function buddySecretValid(input: {
  deviceId: string;
  operatorUserId: string;
  targetEmployeeId: string;
  secret: string;
}) {
  const expected = buddySecret(input.deviceId, input.operatorUserId, input.targetEmployeeId);
  const a = Buffer.from(input.secret);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const KIOSK_ROLES = ["ADMIN", "HR", "MANAGER"] as const;
