import { createHash } from "node:crypto";
import { db } from "./db";
import type { RateLimitResult } from "./ratelimit";

function safeKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export interface SharedRateLimitOptions {
  /** When false, only reads the bucket (no attempt is consumed). Default true. */
  consume?: boolean;
}

/** Atomic PostgreSQL fixed-window reservation, shared across all replicas. */
export async function sharedRateLimit(key: string, max: number, windowMs: number, options?: SharedRateLimitOptions): Promise<RateLimitResult> {
  const hashed = safeKey(key);
  const now = new Date();
  const cutoff = new Date(now.getTime() - windowMs);
  let bucket: { count: number; windowStart: Date } | null;
  if (options?.consume === false) {
    bucket = await db.rateLimitBucket.findUnique({ where: { key: hashed }, select: { count: true, windowStart: true } });
    if (!bucket || bucket.windowStart <= cutoff) return { allowed: true, remaining: max };
    const allowed = bucket.count < max;
    return { allowed, remaining: Math.max(0, max - bucket.count), windowStart: bucket.windowStart,
      ...(allowed ? {} : { retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart.getTime() + windowMs - now.getTime()) / 1000)) }) };
  }

  // The WHERE on the conflict update guarantees that over-limit requests do
  // not consume or acquire a reservation. It also avoids peek-then-increment
  // races and serializable transaction retries under a concurrent burst.
  const rows = await db.$queryRaw<{ count: number; windowStart: Date }[]>`
    INSERT INTO "RateLimitBucket" ("key", "windowStart", "count", "updatedAt")
    VALUES (${hashed}, ${now}, 1, ${now})
    ON CONFLICT ("key") DO UPDATE SET
      "windowStart" = CASE WHEN "RateLimitBucket"."windowStart" <= ${cutoff} THEN EXCLUDED."windowStart" ELSE "RateLimitBucket"."windowStart" END,
      "count" = CASE WHEN "RateLimitBucket"."windowStart" <= ${cutoff} THEN 1 ELSE "RateLimitBucket"."count" + 1 END,
      "updatedAt" = EXCLUDED."updatedAt"
    WHERE "RateLimitBucket"."windowStart" <= ${cutoff} OR "RateLimitBucket"."count" < ${max}
    RETURNING "count", "windowStart"`;
  bucket = rows[0] ?? null;
  if (!bucket) {
    const current = await db.rateLimitBucket.findUnique({ where: { key: hashed }, select: { windowStart: true } });
    return { allowed: false, remaining: 0, retryAfterSeconds: current ? Math.max(1, Math.ceil((current.windowStart.getTime() + windowMs - now.getTime()) / 1000)) : 1 };
  }
  if (Math.random() < 0.01) {
    void db.rateLimitBucket.deleteMany({ where: { updatedAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }).catch(() => undefined);
  }
  return { allowed: true, remaining: Math.max(0, max - bucket.count), windowStart: bucket.windowStart };
}

/** Release only this window's reservation; never decrement a newer window. */
export async function releaseRateLimit(key: string, windowStart?: Date): Promise<void> {
  if (!windowStart) return;
  await db.rateLimitBucket.updateMany({
    where: { key: safeKey(key), windowStart, count: { gt: 0 } },
    data: { count: { decrement: 1 } },
  });
}
