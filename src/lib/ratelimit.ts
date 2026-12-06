/**
 * NupurHRMS — lightweight in-memory rate limiter.
 *
 * Sliding-window counter keyed by arbitrary strings (e.g. "email|ip").
 * Good enough for a single-node deployment and for protecting the
 * login endpoint from credential stuffing. For multi-node setups,
 * swap the Map for a shared store (Redis) — the interface stays the same.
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

/** Extract a best-effort client IP from proxy headers (for limiter keys). */
export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "local";
}
