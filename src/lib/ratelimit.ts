/**
 * Lightweight synchronous sliding-window primitive used by unit tests.
 * Production routes use `sharedRateLimit` from ratelimit-server.ts, backed by
 * PostgreSQL so limits remain consistent across replicas and restarts.
 */

interface Bucket {
  timestamps: number[];
}

const buckets = new Map<string, Bucket>();

/** Periodically drop stale buckets so the map never grows unbounded. */
let lastSweep = 0;
function sweep(now: number, windowMs: number) {
  if (now - lastSweep < windowMs) return;
  lastSweep = now;
  for (const [key, bucket] of buckets) {
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);
    if (bucket.timestamps.length === 0) buckets.delete(key);
  }
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the caller may retry (only set when blocked). */
  retryAfterSeconds?: number;
  remaining: number;
  /** Identifies the fixed window used for an atomic reservation. */
  windowStart?: Date;
}

/**
 * Consume one attempt for `key`. Returns `allowed: false` once
 * `max` attempts have been made inside `windowMs`.
 */
export function rateLimit(key: string, max: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  sweep(now, windowMs);

  const bucket = buckets.get(key) ?? { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);

  if (bucket.timestamps.length >= max) {
    const oldest = bucket.timestamps[0];
    buckets.set(key, bucket);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      remaining: 0,
    };
  }

  bucket.timestamps.push(now);
  buckets.set(key, bucket);
  return { allowed: true, remaining: max - bucket.timestamps.length };
}

/** Test helper: clear all buckets. */
export function resetRateLimiter() {
  buckets.clear();
  lastSweep = 0;
}

/**
 * Use proxy headers only when the deployment explicitly trusts its edge proxy.
 * Otherwise a direct client could forge X-Forwarded-For to evade per-IP limits;
 * callers still remain limited by their account/email portion of the key.
 */
/**
 * The caller's address only when the deployment trusts its proxy; otherwise
 * null. Use this for per-address buckets: without a trusted proxy every
 * caller would share one bucket, so one noisy client could lock out all.
 */
export function trustedClientIp(req: Request): string | null {
  if (process.env.TRUST_PROXY_HEADERS !== "true") return null;
  return clientIp(req);
}

export function clientIp(req: Request): string {
  if (process.env.TRUST_PROXY_HEADERS !== "true") return "untrusted-proxy";
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown-proxy-client";
}
