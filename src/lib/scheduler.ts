import { db } from "./db";
import { logError } from "./logger";

/**
 * Background job scheduler.
 *
 * There is no in-process timer and no queue: an external cron (crontab, a
 * Docker sidecar, Vercel Cron...) calls POST /api/cron/run with the
 * CRON_SECRET bearer token, which runs every registered job (`runAll`), or one
 * with ?job=name. Administrators can also run a job for their own company
 * from Settings > Scheduler (`triggeredBy: "MANUAL"`). See docs/SCHEDULER.md.
 *
 * Every run is recorded in ScheduledJobRun, one row per job and company
 * (companyId null for platform-wide jobs):
 *
 *  - Lock: a run inserts its row as RUNNING. A partial unique index
 *    ("ScheduledJobRun_one_running": job + company WHERE status = RUNNING)
 *    makes that insert fail while another run of the same job for the same
 *    company is in progress; the newcomer is then recorded as SKIPPED.
 *  - Stale runs: a RUNNING row older than the job's `timeoutMinutes` (the
 *    process died, the platform killed the request) is marked FAILED
 *    ("timed out") before a new run starts, so a crash never blocks a job
 *    forever. A run that finishes after being marked stale does not overwrite
 *    that FAILED row.
 *  - Isolation: per-company jobs run each company separately and catch its
 *    errors, so one tenant's failure never stops the others.
 *  - Results hold counts only (numbers, short strings, booleans): never names,
 *    emails or other personal data. Errors are stored as a short message and
 *    the full error goes to the log.
 *
 * Jobs must be idempotent: cron may call more often than planned, retry after
 * a timeout, or overlap with a manual run (the lock covers overlap per company,
 * not repeated runs).
 *
 * Bookkeeping times (startedAt, finishedAt, staleness) use the real clock;
 * `now` is passed to the job for its business logic (tests can move it).
 */

export type JobDb = typeof db;
export type JobResult = Record<string, number | string | boolean>;
export interface JobContext {
  db: JobDb;
  /** Set for per-company jobs: the only company the run may touch. */
  companyId?: string;
  now: Date;
}
export interface JobDefinition {
  /** Stable key, kebab-case (stored in ScheduledJobRun.job). */
  name: string;
  label: string;
  /** Run once per active (non-suspended) company, with ctx.companyId set. */
  perCompany: boolean;
  /** A RUNNING row older than this is considered dead. */
  timeoutMinutes: number;
  run(ctx: JobContext): Promise<JobResult>;
}
export type JobTrigger = "CRON" | "MANUAL";
export type RunStatus = "SUCCESS" | "FAILED" | "SKIPPED";
export interface CompanyRun { runId: string; companyId: string | null; status: RunStatus; result?: JobResult; error?: string }
export interface JobRunSummary { job: string; companies: number; success: number; failed: number; skipped: number; runs: CompanyRun[] }

const JOB_NAME = /^[a-z][a-z0-9-]{1,48}$/;
// Survives module re-evaluation in development (hot reload) like the Prisma client.
const registry: Map<string, JobDefinition> = ((globalThis as unknown as { __hrmsJobs?: Map<string, JobDefinition> }).__hrmsJobs ??= new Map());

/** Add (or replace, on hot reload) a job. */
export function registerJob(job: JobDefinition): JobDefinition {
  if (!JOB_NAME.test(job.name)) throw new Error(`Invalid job name "${job.name}"`);
  if (!Number.isInteger(job.timeoutMinutes) || job.timeoutMinutes < 1 || job.timeoutMinutes > 24 * 60) throw new Error(`Job ${job.name}: timeoutMinutes must be 1 to 1440`);
  registry.set(job.name, job);
  return job;
}

export function getJob(name: string): JobDefinition | undefined {
  return registry.get(name);
}

/** Registered jobs, in registration order. */
export function listJobs(): JobDefinition[] {
  return [...registry.values()];
}

/** Only flat counts / short labels survive into resultJson. */
function cleanResult(result: unknown): JobResult {
  const out: JobResult = {};
  if (!result || typeof result !== "object" || Array.isArray(result)) return out;
  for (const [key, value] of Object.entries(result as Record<string, unknown>).slice(0, 50)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.slice(0, 200);
  }
  return out;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split("\n")[0] || "Job failed").slice(0, 300);
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: { code?: unknown } } | null;
  if (!e) return false;
  // P2002 from the ORM; a raw or functional-index violation surfaces as MySQL 1062 (ER_DUP_ENTRY).
  if (e.code === "P2002" || e.code === "1062" || e.meta?.code === "1062") return true;
  return typeof e.message === "string" && (e.message.includes("ScheduledJobRun_one_running") || e.message.includes("Unique constraint") || e.message.includes("Duplicate entry"));
}

/** Run one job for one company (or the platform, companyId null) under the lock. */
async function runOne(job: JobDefinition, companyId: string | null, triggeredBy: JobTrigger, now: Date): Promise<CompanyRun> {
  const staleBefore = new Date(Date.now() - job.timeoutMinutes * 60_000);
  await db.scheduledJobRun.updateMany({
    where: { job: job.name, companyId, status: "RUNNING", startedAt: { lt: staleBefore } },
    data: { status: "FAILED", finishedAt: new Date(), error: `Timed out after ${job.timeoutMinutes} minutes` },
  });

  let runId: string;
  try {
    runId = (await db.scheduledJobRun.create({ data: { job: job.name, companyId, status: "RUNNING", triggeredBy }, select: { id: true } })).id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const at = new Date();
    const skipped = await db.scheduledJobRun.create({
      data: { job: job.name, companyId, status: "SKIPPED", triggeredBy, startedAt: at, finishedAt: at, error: "Already running" },
      select: { id: true },
    });
    return { runId: skipped.id, companyId, status: "SKIPPED", error: "Already running" };
  }

  try {
    const result = cleanResult(await job.run({ db, ...(companyId ? { companyId } : {}), now }));
    await db.scheduledJobRun.updateMany({ where: { id: runId, status: "RUNNING" }, data: { status: "SUCCESS", finishedAt: new Date(), resultJson: result } });
    return { runId, companyId, status: "SUCCESS", result };
  } catch (error) {
    logError("scheduler", error, { job: job.name, companyId });
    const message = errorText(error);
    await db.scheduledJobRun
      .updateMany({ where: { id: runId, status: "RUNNING" }, data: { status: "FAILED", finishedAt: new Date(), error: message } })
      .catch((e) => logError("scheduler", e, { job: job.name, companyId, step: "record failure" }));
    return { runId, companyId, status: "FAILED", error: message };
  }
}

export interface RunJobOptions {
  triggeredBy: JobTrigger;
  /** Per-company jobs only: run just this company (manual runs always set it). */
  companyId?: string;
  now?: Date;
}

/**
 * Run a registered job. Per-company jobs run every active company in turn
 * (or only `companyId`); a failure in one company is recorded and the rest
 * still run. Throws only for an unknown job or an invalid company.
 */
export async function runJob(name: string, options: RunJobOptions): Promise<JobRunSummary> {
  const job = getJob(name);
  if (!job) throw new Error(`Unknown job "${name}"`);
  const now = options.now ?? new Date();
  let targets: (string | null)[];
  if (!job.perCompany) {
    if (options.companyId) throw new Error(`Job ${name} runs for the whole platform, not one company`);
    targets = [null];
  } else if (options.companyId) {
    const company = await db.company.findFirst({ where: { id: options.companyId, isSuspended: false }, select: { id: true } });
    if (!company) throw new Error("Company not found or suspended");
    targets = [company.id];
  } else {
    targets = (await db.company.findMany({ where: { isSuspended: false }, select: { id: true }, orderBy: { id: "asc" } })).map((c) => c.id);
  }

  const runs: CompanyRun[] = [];
  for (const companyId of targets) {
    try {
      runs.push(await runOne(job, companyId, options.triggeredBy, now));
    } catch (error) {
      // Bookkeeping itself failed (database hiccup): note it and move on.
      logError("scheduler", error, { job: name, companyId, step: "lock" });
      runs.push({ runId: "", companyId, status: "FAILED", error: errorText(error) });
    }
  }
  return {
    job: name,
    companies: targets.length,
    success: runs.filter((r) => r.status === "SUCCESS").length,
    failed: runs.filter((r) => r.status === "FAILED").length,
    skipped: runs.filter((r) => r.status === "SKIPPED").length,
    runs,
  };
}

/** Every registered job, one after another (cron entry point). */
export async function runAll(now: Date = new Date(), triggeredBy: JobTrigger = "CRON"): Promise<JobRunSummary[]> {
  const out: JobRunSummary[] = [];
  for (const job of listJobs()) out.push(await runJob(job.name, { triggeredBy, now }));
  return out;
}
