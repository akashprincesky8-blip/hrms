/**
 * Abuse guards for the unauthenticated punch surfaces (office kiosk, PIN
 * terminal, PIN-reset slips): bounded JSON bodies and rate limits whose
 * trips are audited and reported to HR once per window, so a burst of
 * attempts is visible instead of silent.
 */
import { db } from "./db";
import { ApiError } from "./errors";
import { readJson } from "./body";
import { writeAudit } from "./audit";
import { notifyUsers } from "./notify";
import { sharedRateLimit } from "./ratelimit-server";
import { logError, logInfo } from "./logger";

/** Bounded JSON body; malformed JSON is null (the caller's schema answers), an oversized body is a 413. */
export async function readBodyOrNull(req: Request, maxBytes: number): Promise<unknown> {
  try {
    return await readJson(req, maxBytes);
  } catch (error) {
    if (error instanceof ApiError && error.status === 413) throw error;
    return null;
  }
}

export interface BurstInfo {
  companyId: string;
  /** Audit action, e.g. KIOSK_PUNCH_BURST. */
  action: string;
  entity: string;
  entityId?: string;
  meta?: Record<string, unknown>;
  /** Notification title for ADMIN/HR; omit to audit only. */
  alertTitle?: string;
  alertBody?: string;
}

/**
 * Record a tripped limit: one audit row (and one HR/Admin notification) per
 * key and window, however many requests keep hitting it.
 */
export async function reportBurst(key: string, windowMs: number, burst: BurstInfo) {
  try {
    const first = await sharedRateLimit(`burst-report:${key}`, 1, windowMs);
    if (!first.allowed) return;
    await writeAudit({ companyId: burst.companyId, action: burst.action, entity: burst.entity, entityId: burst.entityId, meta: { key: key.split(":")[0], ...burst.meta } });
    if (burst.alertTitle) {
      const users = await db.user.findMany({ where: { companyId: burst.companyId, isActive: true, role: { in: ["ADMIN", "HR"] } }, select: { id: true }, take: 50 });
      await notifyUsers(db, users.map((u) => u.id), { title: burst.alertTitle, body: burst.alertBody, link: "/attendance/devices", type: "ATTENDANCE" });
    }
    logInfo("punch-guard", "Rate limit tripped", { action: burst.action, companyId: burst.companyId });
  } catch (error) {
    // Never turn a refused request into a 500 because the report failed.
    logError("punch-guard", error, { action: burst.action });
  }
}

/**
 * Consume one attempt of `key`; over the limit, report the burst and refuse
 * with 429. Returns the reservation so a caller counting only failures can
 * release it.
 */
export async function guardLimit(key: string, max: number, windowMs: number, message: string, burst?: BurstInfo) {
  const result = await sharedRateLimit(key, max, windowMs);
  if (!result.allowed) {
    if (burst) await reportBurst(key, windowMs, burst);
    throw new RateLimitedError(message, result.retryAfterSeconds ?? 60);
  }
  return result;
}

export class RateLimitedError extends ApiError {
  retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number) {
    super(429, message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
