import { createHash } from "node:crypto";
import { db } from "./db";
import { withTxRetry } from "./tx-retry";
import type { RateLimitResult } from "./ratelimit";

function safeKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export interface SharedRateLimitOptions {
  /** When false, only reads the bucket (no attempt is consumed). Default true. */
  consume?: boolean;
}

/** Atomic fixed-window reservation in the database, shared across all replicas. */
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

  // One short transaction per attempt: the upsert creates the bucket or takes
  // its row lock (ON DUPLICATE KEY UPDATE locks exclusively, so concurrent
  // attempts on one key queue instead of deadlocking), the locking read sees
  // the current window, and only an attempt within the limit writes. An
  // over-limit attempt neither consumes nor moves the window.
  const decision = await withTxRetry(() => db.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO RateLimitBucket (\`key\`, windowStart, \`count\`, updatedAt)
      VALUES (${hashed}, ${now}, 0, ${now})
      ON DUPLICATE KEY UPDATE \`key\` = \`key\``;
    const rows = await tx.$queryRaw<{ count: number | bigint; windowStart: Date }[]>`
      SELECT \`count\`, windowStart FROM RateLimitBucket WHERE \`key\` = ${hashed} FOR UPDATE`;
    const current = rows[0];
    if (!current) return null;
    const count = Number(current.count);
    const windowStart = new Date(current.windowStart);
    if (windowStart <= cutoff) {
      await tx.rateLimitBucket.update({ where: { key: hashed }, data: { windowStart: now, count: 1, updatedAt: now } });
      return { allowed: true as const, count: 1, windowStart: now };
    }
    if (count < max) {
      await tx.rateLimitBucket.update({ where: { key: hashed }, data: { count: count + 1, updatedAt: now } });
      return { allowed: true as const, count: count + 1, windowStart };
    }
    return { allowed: false as const, windowStart };
  }));
  if (!decision?.allowed) {
    return { allowed: false, remaining: 0, retryAfterSeconds: decision ? Math.max(1, Math.ceil((decision.windowStart.getTime() + windowMs - now.getTime()) / 1000)) : 1 };
  }
  bucket = { count: decision.count, windowStart: decision.windowStart };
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
