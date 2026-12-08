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

/** PostgreSQL-backed limiter: consistent across replicas and process restarts. */
export async function sharedRateLimit(key: string, max: number, windowMs: number, options?: SharedRateLimitOptions): Promise<RateLimitResult> {
  const consume = options?.consume ?? true;
  const hashed = safeKey(key);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const result = await db.$transaction(async (tx) => {
        const now = new Date();
        const existing = await tx.rateLimitBucket.findUnique({ where: { key: hashed } });
        const expired = !existing || now.getTime() - existing.windowStart.getTime() >= windowMs;
        if (!consume) {
          const count = expired ? 0 : existing.count;
          const allowed = count < max;
          return {
            allowed,
            remaining: Math.max(0, max - count),
            ...(allowed || expired ? {} : { retryAfterSeconds: Math.max(1, Math.ceil((existing.windowStart.getTime() + windowMs - now.getTime()) / 1000)) }),
          };
        }
        const bucket = expired
          ? await tx.rateLimitBucket.upsert({
              where: { key: hashed },
              create: { key: hashed, windowStart: now, count: 1 },
              update: { windowStart: now, count: 1 },
            })
          : await tx.rateLimitBucket.update({ where: { key: hashed }, data: { count: { increment: 1 } } });
        const allowed = bucket.count <= max;
        return {
          allowed,
          remaining: Math.max(0, max - bucket.count),
          ...(allowed ? {} : { retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart.getTime() + windowMs - now.getTime()) / 1000)) }),
        };
      }, { isolationLevel: "Serializable" });
      // Opportunistic bounded cleanup; correctness does not depend on it.
      if (Math.random() < 0.01) {
        void db.rateLimitBucket.deleteMany({ where: { updatedAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }).catch(() => undefined);
      }
      return result;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
      if (code === "P2034" && attempt < 3) continue;
      throw error;
    }
  }
  return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil(windowMs / 1000) };
}
