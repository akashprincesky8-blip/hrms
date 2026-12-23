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
import { trustedClientIp } from "./ratelimit";
import { sharedRateLimit } from "./ratelimit-server";
import { sessionSecret } from "./session-secret";

const DEVICE_RATE_LIMIT = 240;

/**
 * Resolve the calling device from `x-device-key`. The budget is per device
 * (after the key is verified), so an unauthenticated caller who guesses a
 * key prefix cannot exhaust a real device's budget. Unknown keys are only
 * throttled per source address when the proxy is trusted.
 */
export async function authenticateDevice(req: Request) {
  const key = req.headers.get("x-device-key") ?? "";
  if (!key.startsWith("pdev_")) throw new ApiError(401, "Device key missing");
  const keyHash = createHash("sha256").update(key).digest("hex");
  const device = await db.punchDevice.findFirst({ where: { keyHash, isActive: true } });
  if (!device) {
    const ip = trustedClientIp(req);
    if (ip) {
      const bad = await sharedRateLimit(`kiosk-unknown:${ip}`, 60, 60_000);
      if (!bad.allowed) throw new ApiError(429, "Too many requests from this address. Wait a minute.");
    }
    throw new ApiError(401, "This office device is not registered or was disabled");
  }
  // Postgres-backed like every other production throttle, so the budget holds
  // across replicas and restarts instead of being per-process.
  const limit = await sharedRateLimit(`kiosk-device:${device.id}`, DEVICE_RATE_LIMIT, 60_000);
  if (!limit.allowed) throw new ApiError(429, "Too many requests from this device. Wait a minute.");
  return device;
}

/**
 * Device-key authentication for the face-kiosk endpoints (/api/punch/**).
 * Attendance machines (biometric/RFID/PIN hardware) push to
 * /api/devices/punches instead; their key must not open the kiosk flow
 * (roster download, identify, punch).
 */
export async function authenticateKiosk(req: Request) {
  const device = await authenticateDevice(req);
  if (device.deviceType !== "FACE_KIOSK") {
    throw new ApiError(403, "This device is an attendance machine. It sends punches to /api/devices/punches.");
  }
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

/** How long a supervisor's buddy-punch verification stays usable. */
export const BUDDY_SECRET_TTL_MS = 120_000;

function buddyMac(deviceId: string, operatorUserId: string, targetEmployeeId: string, exp: number) {
  return createHmac("sha256", sessionSecret())
    .update(`buddy:${deviceId}:${operatorUserId}:${targetEmployeeId}:${exp}`)
    .digest("base64url");
}

/**
 * Secret proving a supervisor/HR/Manager verified a coworker's punch on this
 * device. It is bound to the device, the operator and the target employee,
 * and expires after BUDDY_SECRET_TTL_MS (`<exp>.<mac>`).
 */
export function buddySecret(deviceId: string, operatorUserId: string, targetEmployeeId: string, now = Date.now()) {
  const exp = now + BUDDY_SECRET_TTL_MS;
  return `${exp}.${buddyMac(deviceId, operatorUserId, targetEmployeeId, exp)}`;
}

export function buddySecretValid(input: {
  deviceId: string;
  operatorUserId: string;
  targetEmployeeId: string;
  secret: string;
  now?: number;
}) {
  const [expText, mac] = input.secret.split(".");
  const exp = Number(expText);
  if (!mac || !Number.isSafeInteger(exp) || exp < (input.now ?? Date.now())) return false;
  const expected = buddyMac(input.deviceId, input.operatorUserId, input.targetEmployeeId, exp);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const KIOSK_ROLES = ["ADMIN", "HR", "MANAGER"] as const;

/**
 * Upper bounds for the lists a kiosk downloads. They keep one request bounded;
 * when a company outgrows them the response says so (`truncated`) and the
 * server logs it, instead of silently dropping people from the device.
 */
export const KIOSK_EMPLOYEE_LIMIT = 1000;
export const KIOSK_ROSTER_LIMIT = 2000;
/** Status covers today + yesterday, so up to two records per employee. */
export const KIOSK_STATUS_LIMIT = 2 * KIOSK_ROSTER_LIMIT;
