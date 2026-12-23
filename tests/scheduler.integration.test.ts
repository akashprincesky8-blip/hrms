import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Scheduler against a real embedded PostgreSQL (real migrations, so the
 * one-RUNNING-per-job-and-company partial index is the lock): locking and
 * SKIPPED runs, stale run recovery, per-company failure isolation, manual
 * runs scoped to the admin's company, and the cron secret.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { registerJob, runJob, listJobs } from "../src/lib/scheduler";
import "../src/lib/jobs";
import { GET as cronGet, POST as cronRun } from "../src/app/api/cron/run/route";
import { GET as listScheduler, POST as runScheduler } from "../src/app/api/scheduler/route";

const SECRET = "test-cron-secret-0123456789abcdef";
const req = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const bearer = (secret = SECRET) => ({ authorization: `Bearer ${secret}` });
type Who = { sub: string; role: string; companyId?: string };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.companyId = who.companyId ?? "c"; };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR" };
const ADMIN2: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };

const calls: string[] = [];
registerJob({ name: "test-ok", label: "Test ok", perCompany: true, timeoutMinutes: 30, run: async ({ companyId }) => { calls.push(`ok:${companyId}`); return { touched: 1, company: companyId === "c" ? "first" : "second", note: "x".repeat(500) }; } });
registerJob({
  name: "test-boom", label: "Test boom", perCompany: true, timeoutMinutes: 30,
  run: async ({ companyId }) => { calls.push(`boom:${companyId}`); if (companyId === "c") throw new Error("tenant c exploded\nstack line"); return { done: 1 }; },
});
let release: () => void = () => {};
const gate = new Promise<void>((resolve) => { release = resolve; });
registerJob({ name: "test-slow", label: "Test slow", perCompany: true, timeoutMinutes: 30, run: async ({ companyId }) => { if (companyId === "c") await gate; return { ok: true }; } });
registerJob({ name: "test-global", label: "Test global", perCompany: false, timeoutMinutes: 5, run: async ({ companyId }) => ({ scoped: !!companyId }) });

describe("scheduler", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-scheduler-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;
    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }, { id: "c3", name: "Suspended", code: "C3", isSuspended: true }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u2-admin", "ADMIN", "c2")] });
  }, 180_000);

  beforeEach(() => { as(ADMIN); calls.length = 0; vi.stubEnv("CRON_SECRET", SECRET); });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    release();
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("refuses the cron endpoint without the right secret", async () => {
    expect((await cronRun(req("POST", "/api/cron/run?job=test-ok"), undefined)).status).toBe(401);
    expect((await cronRun(req("POST", "/api/cron/run?job=test-ok", bearer("short")), undefined)).status).toBe(401);
    expect((await cronRun(req("POST", "/api/cron/run?job=test-ok", bearer("wrong-secret-wrong-secret-wrong")), undefined)).status).toBe(401);
    expect((await cronGet(req("GET", "/api/cron/run?job=test-ok", bearer("wrong-secret-wrong-secret-wrong")), undefined)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "too-short-secret");
    expect((await cronRun(req("POST", "/api/cron/run?job=test-ok", bearer("too-short-secret")), undefined)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    expect((await cronRun(req("POST", "/api/cron/run?job=test-ok", { authorization: "Bearer " }), undefined)).status).toBe(401);
    expect(calls).toEqual([]);
    expect(await db.scheduledJobRun.count()).toBe(0);
    vi.stubEnv("CRON_SECRET", SECRET);
    expect((await cronRun(req("POST", "/api/cron/run?job=nope", bearer()), undefined)).status).toBe(404);
  });

  it("runs a per-company job for every active company and keeps counts only", async () => {
    const res = await cronRun(req("POST", "/api/cron/run?job=test-ok", bearer()), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jobs).toEqual([{ job: "test-ok", companies: 2, success: 2, failed: 0, skipped: 0 }]);
    expect(JSON.stringify(body)).not.toContain("c2");
    expect(calls.sort()).toEqual(["ok:c", "ok:c2"]); // the suspended company is not run
    const rows = await db.scheduledJobRun.findMany({ where: { job: "test-ok" }, orderBy: { companyId: "asc" } });
    expect(rows.map((r) => [r.companyId, r.status, r.triggeredBy])).toEqual([["c", "SUCCESS", "CRON"], ["c2", "SUCCESS", "CRON"]]);
    expect(rows[0].finishedAt).not.toBeNull();
    const result = rows[0].resultJson as Record<string, unknown>;
    expect(result.touched).toBe(1);
    expect(String(result.note).length).toBe(200); // long strings are clipped
  });

  it("isolates one company's failure from the others", async () => {
    const summary = await runJob("test-boom", { triggeredBy: "CRON" });
    expect([summary.success, summary.failed]).toEqual([1, 1]);
    expect(calls.sort()).toEqual(["boom:c", "boom:c2"]);
    const rows = await db.scheduledJobRun.findMany({ where: { job: "test-boom" }, orderBy: { companyId: "asc" } });
    expect(rows.map((r) => [r.companyId, r.status])).toEqual([["c", "FAILED"], ["c2", "SUCCESS"]]);
    expect(rows[0].error).toBe("tenant c exploded");
    expect(rows[0].finishedAt).not.toBeNull();
  });

  it("locks a job per company: an overlapping run is SKIPPED, other companies still run", async () => {
    const first = runJob("test-slow", { triggeredBy: "CRON", companyId: "c" });
    for (let i = 0; i < 100 && !(await db.scheduledJobRun.count({ where: { job: "test-slow", companyId: "c", status: "RUNNING" } })); i++) await new Promise((r) => setTimeout(r, 20));
    const second = await runJob("test-slow", { triggeredBy: "MANUAL", companyId: "c" });
    expect(second.runs[0]).toMatchObject({ status: "SKIPPED", error: "Already running" });
    const other = await runJob("test-slow", { triggeredBy: "CRON", companyId: "c2" });
    expect(other.runs[0].status).toBe("SUCCESS");
    release();
    expect((await first).runs[0].status).toBe("SUCCESS");
    const rows = await db.scheduledJobRun.findMany({ where: { job: "test-slow", companyId: "c" }, orderBy: { startedAt: "asc" } });
    expect(rows.map((r) => r.status).sort()).toEqual(["SKIPPED", "SUCCESS"]);
    // The lock is released: the next run goes through.
    expect((await runJob("test-slow", { triggeredBy: "CRON", companyId: "c" })).runs[0].status).toBe("SUCCESS");
  });

  it("recovers a stale RUNNING row (older than the timeout) and respects a fresh one", async () => {
    const stale = await db.scheduledJobRun.create({ data: { job: "test-ok", companyId: "c", status: "RUNNING", startedAt: new Date(Date.now() - 2 * 3600_000) } });
    const summary = await runJob("test-ok", { triggeredBy: "CRON", companyId: "c" });
    expect(summary.runs[0].status).toBe("SUCCESS");
    const old = await db.scheduledJobRun.findUniqueOrThrow({ where: { id: stale.id } });
    expect(old.status).toBe("FAILED");
    expect(old.error).toMatch(/Timed out/);
    expect(old.finishedAt).not.toBeNull();

    const fresh = await db.scheduledJobRun.create({ data: { job: "test-ok", companyId: "c", status: "RUNNING", startedAt: new Date(Date.now() - 60_000) } });
    expect((await runJob("test-ok", { triggeredBy: "CRON", companyId: "c" })).runs[0].status).toBe("SKIPPED");
    expect((await db.scheduledJobRun.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe("RUNNING");
    await db.scheduledJobRun.update({ where: { id: fresh.id }, data: { status: "FAILED", finishedAt: new Date() } });
  });

  it("runs platform-wide jobs once, without a company", async () => {
    const summary = await runJob("test-global", { triggeredBy: "CRON" });
    expect(summary.runs).toEqual([expect.objectContaining({ companyId: null, status: "SUCCESS", result: { scoped: false } })]);
    await expect(runJob("test-global", { triggeredBy: "MANUAL", companyId: "c" })).rejects.toThrow(/whole platform/);
    await expect(runJob("test-ok", { triggeredBy: "MANUAL", companyId: "c3" })).rejects.toThrow(/suspended/);
    await expect(runJob("missing", { triggeredBy: "CRON" })).rejects.toThrow(/Unknown job/);
  });

  it("lets an ADMIN run a job for their own company only and lists only that company's runs", async () => {
    as(HR);
    expect((await listScheduler(req("GET", "/api/scheduler"), undefined)).status).toBe(403);
    expect((await runScheduler(req("POST", "/api/scheduler", {}, { job: "test-ok" }), undefined)).status).toBe(403);

    as(ADMIN);
    expect((await runScheduler(req("POST", "/api/scheduler", {}, { job: "nope" }), undefined)).status).toBe(404);
    expect((await runScheduler(req("POST", "/api/scheduler", {}, { job: "test-global" }), undefined)).status).toBe(400);
    expect((await runScheduler(req("POST", "/api/scheduler", {}, {}), undefined)).status).toBe(400);
    const res = await runScheduler(req("POST", "/api/scheduler", {}, { job: "test-ok", companyId: "c2" }), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("SUCCESS");
    expect(body.run).toMatchObject({ job: "test-ok", status: "SUCCESS", triggeredBy: "MANUAL" });
    expect(calls).toEqual(["ok:c"]); // never another company, whatever the body says
    expect(await db.scheduledJobRun.count({ where: { triggeredBy: "MANUAL", companyId: "c2" } })).toBe(0);
    expect(await db.auditLog.count({ where: { companyId: "c", action: "SCHEDULED_JOB_RUN" } })).toBe(1);

    const list = await listScheduler(req("GET", "/api/scheduler?pageSize=2"), undefined);
    expect(list.status).toBe(200);
    const data = await list.json();
    expect(data.jobs.map((j: { name: string }) => j.name)).toEqual(listJobs().map((j) => j.name));
    expect(data.jobs.map((j: { name: string }) => j.name)).toEqual(expect.arrayContaining(["task-reminders", "device-health", "expiry-alerts", "approval-sla"]));
    const ok = data.jobs.find((j: { name: string }) => j.name === "test-ok");
    expect(ok.lastRun).toMatchObject({ status: "SUCCESS", triggeredBy: "MANUAL" });
    expect(ok.lastSuccessAt).not.toBeNull();
    expect(data.jobs.find((j: { name: string }) => j.name === "test-global")).toMatchObject({ canRun: false, lastRun: null });
    expect(data.runs).toHaveLength(2);
    expect(data.pagination.total).toBe(await db.scheduledJobRun.count({ where: { companyId: "c" } }));

    const filtered = await (await listScheduler(req("GET", "/api/scheduler?job=test-boom"), undefined)).json();
    expect(filtered.runs.map((r: { status: string }) => r.status)).toEqual(["FAILED"]);
    expect((await listScheduler(req("GET", "/api/scheduler?job=nope"), undefined)).status).toBe(404);
    expect((await listScheduler(req("GET", "/api/scheduler?pageSize=1000"), undefined)).status).toBe(400);

    as(ADMIN2);
    const theirs = await (await listScheduler(req("GET", "/api/scheduler?pageSize=100"), undefined)).json();
    expect(theirs.runs.every((r: { id: string }) => r.id)).toBe(true);
    expect(theirs.pagination.total).toBe(await db.scheduledJobRun.count({ where: { companyId: "c2" } }));
    expect(theirs.jobs.find((j: { name: string }) => j.name === "test-boom").lastRun.status).toBe("SUCCESS");
  });

  it("runs every registered job from the cron endpoint (GET for Vercel Cron too)", async () => {
    await db.scheduledJobRun.updateMany({ where: { status: "RUNNING" }, data: { status: "FAILED" } });
    const res = await cronGet(req("GET", "/api/cron/run", bearer()), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    const byJob = Object.fromEntries(body.jobs.map((j: { job: string }) => [j.job, j]));
    for (const name of ["task-reminders", "device-health", "expiry-alerts", "approval-sla", "test-ok", "test-slow"]) {
      expect(byJob[name]).toEqual({ job: name, companies: 2, success: 2, failed: 0, skipped: 0 });
    }
    expect(byJob["test-boom"]).toMatchObject({ success: 1, failed: 1 });
    expect(byJob["test-global"]).toMatchObject({ companies: 1, success: 1 });
  });
});
