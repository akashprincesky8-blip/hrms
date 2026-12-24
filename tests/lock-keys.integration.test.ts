import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type SqlClient, type TestDb } from "./helpers/test-db";

/**
 * lock-keys job on a real MySQL database (real migrations): pre-creates the
 * period / attendance-lock HrmsLock rows for the current and next month on
 * the company calendar, purges only the company's stale HrmsLockIntent rows,
 * and gives up (without failing) when a live writer holds one.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { listJobs } from "../src/lib/jobs";
import lockKeysJob from "../src/lib/jobs/lock-keys";

describe("lock-keys job", () => {
  let t: TestDb;
  let db: PrismaClient;
  let sql: SqlClient;

  const run = (companyId: string, now: Date) => lockKeysJob.run({ db: db as never, companyId, now });
  const keys = async () => (await db.hrmsLock.findMany({ select: { lockKey: true } })).map((row) => row.lockKey).sort();
  const intents = async () => (await db.hrmsLockIntent.findMany({ select: { lockKey: true } })).map((row) => row.lockKey).sort();

  beforeAll(async () => {
    t = await startTestDb("lock_keys");
    db = t.db;
    shared.db = db;
    sql = await t.connect();
    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }, { id: "cny", name: "New York", code: "NY", timezone: "America/New_York" }] });
  }, 240_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  it("is registered with the scheduler", () => {
    expect(listJobs().map((job) => job.name)).toContain("lock-keys");
  });

  it("creates this and next month's period and attendance-lock keys, once", async () => {
    const result = await run("c", new Date("2026-12-24T06:00:00Z"));
    expect(result).toMatchObject({ keysCreated: 4, intentsDeleted: 0, intentsBusy: false });
    expect(await keys()).toEqual(["attlock:c:2026-12", "attlock:c:2027-01", "period:c:2026-12", "period:c:2027-01"].sort());
    expect(await run("c", new Date("2026-12-24T07:00:00Z"))).toMatchObject({ keysCreated: 0 });
    expect(await keys()).toHaveLength(4);
  });

  it("uses the company calendar for the month (IST by default)", async () => {
    // 2026-12-31 19:00 UTC is already 1 January in India, still 31 December in New York.
    await run("c2", new Date("2026-12-31T19:00:00Z"));
    await run("cny", new Date("2026-12-31T19:00:00Z"));
    const all = await keys();
    expect(all).toEqual(expect.arrayContaining(["period:c2:2027-01", "period:c2:2027-02", "attlock:c2:2027-02", "period:cny:2026-12", "period:cny:2027-01"]));
    expect(all).not.toContain("period:c2:2026-12");
    expect(all).not.toContain("period:cny:2027-02");
  });

  it("purges only the company's intent markers older than two months back", async () => {
    await db.hrmsLockIntent.createMany({
      data: [
        { lockKey: "period:c:2026-09", connId: 1n }, { lockKey: "period:c:2026-09", connId: 2n }, { lockKey: "attlock:c:2026-08", connId: 1n },
        { lockKey: "period:c:2026-10", connId: 1n }, { lockKey: "attlock:c:2026-12", connId: 3n },
        { lockKey: "period:c2:2026-01", connId: 1n }, { lockKey: "period:cx:2026-01", connId: 1n },
      ],
    });
    const result = await run("c", new Date("2026-12-24T06:00:00Z"));
    expect(result).toMatchObject({ intentsDeleted: 3, intentsBusy: false });
    expect(await intents()).toEqual(["attlock:c:2026-12", "period:c2:2026-01", "period:c:2026-10", "period:cx:2026-01"].sort());
  });

  it("leaves an intent a live writer holds and reports it busy instead of failing", async () => {
    await db.hrmsLockIntent.createMany({ data: [{ lockKey: "period:c:2026-07", connId: 9n }] });
    await sql.query("START TRANSACTION");
    await sql.query("SELECT lockKey FROM HrmsLockIntent WHERE lockKey = ? FOR UPDATE", ["period:c:2026-07"]);
    try {
      const started = Date.now();
      const result = await run("c", new Date("2026-12-24T06:00:00Z"));
      expect(result).toMatchObject({ intentsBusy: true });
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(await intents()).toContain("period:c:2026-07");
    } finally {
      await sql.query("ROLLBACK");
    }
    expect(await run("c", new Date("2026-12-24T06:00:00Z"))).toMatchObject({ intentsDeleted: 1, intentsBusy: false });
    expect(await intents()).not.toContain("period:c:2026-07");
  });
});
