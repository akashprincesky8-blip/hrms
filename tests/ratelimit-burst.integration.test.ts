import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * The shared rate limiter under a concurrent burst on real MySQL: exactly
 * `max` attempts win, the rest are refused without consuming, and a release
 * frees exactly one slot of that window.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));

import { releaseRateLimit, sharedRateLimit } from "../src/lib/ratelimit-server";

describe("shared rate limiter burst", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await startTestDb("ratelimit_burst");
    shared.db = t.db;
  }, 240_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  it("lets exactly max of a concurrent burst through, for a new and for an existing bucket", async () => {
    const key = `test:burst:${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 12 }, () => sharedRateLimit(key, 5, 60_000)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    const winners = results.filter((r) => r.allowed);
    expect(new Set(winners.map((r) => r.remaining))).toEqual(new Set([0, 1, 2, 3, 4]));
    expect(results.filter((r) => !r.allowed).every((r) => (r.retryAfterSeconds ?? 0) >= 1)).toBe(true);
    const bucket = await t.db.rateLimitBucket.findMany();
    expect(bucket.map((b) => b.count)).toEqual([5]);

    // A released reservation frees one slot; a second burst gets exactly that one.
    await releaseRateLimit(key, winners[0].windowStart);
    const again = await Promise.all(Array.from({ length: 6 }, () => sharedRateLimit(key, 5, 60_000)));
    expect(again.filter((r) => r.allowed)).toHaveLength(1);
    expect((await t.db.rateLimitBucket.findFirstOrThrow()).count).toBe(5);
  });
});
