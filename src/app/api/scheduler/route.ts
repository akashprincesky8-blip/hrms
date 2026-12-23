import { z } from "zod";
import type { ScheduledJobRun } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { paginationMeta, parsePagination } from "@/lib/validation";
import { getJob, listJobs, runJob } from "@/lib/jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function presentRun(run: ScheduledJobRun) {
  return {
    id: run.id,
    job: run.job,
    status: run.status,
    triggeredBy: run.triggeredBy,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    durationMs: run.finishedAt ? run.finishedAt.getTime() - run.startedAt.getTime() : null,
    result: run.resultJson ?? null,
    error: run.error,
  };
}

/**
 * Scheduled jobs for the session's company (scheduler.manage): every
 * registered job with its latest run here, and this company's recent runs
 * (newest first, ?page / ?pageSize, optional ?job=). Runs of other companies
 * and platform-wide runs are never listed.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "scheduler.manage", "COMPANY");
  const url = new URL(req.url);
  const pagination = parsePagination(url, { defaultPageSize: 20, maxPageSize: 100 });
  if (!pagination) return jsonError("page and pageSize must be positive integers (pageSize up to 100)");
  const jobFilter = url.searchParams.get("job")?.trim() || "";
  if (jobFilter && !getJob(jobFilter)) return jsonError("Unknown job", 404);

  const jobs = listJobs();
  const where = { companyId: session.companyId, ...(jobFilter ? { job: jobFilter } : {}) };
  const [latest, lastSuccess, runs, total] = await Promise.all([
    db.scheduledJobRun.findMany({ where: { companyId: session.companyId, job: { in: jobs.map((j) => j.name) } }, distinct: ["job"], orderBy: [{ job: "asc" }, { startedAt: "desc" }] }),
    db.scheduledJobRun.groupBy({ by: ["job"], where: { companyId: session.companyId, status: "SUCCESS" }, _max: { finishedAt: true } }),
    db.scheduledJobRun.findMany({ where, orderBy: [{ startedAt: "desc" }, { id: "desc" }], skip: pagination.skip, take: pagination.take }),
    db.scheduledJobRun.count({ where }),
  ]);
  const latestBy = new Map(latest.map((run) => [run.job, run]));
  const successBy = new Map(lastSuccess.map((row) => [row.job, row._max.finishedAt]));
  return Response.json({
    jobs: jobs.map((job) => {
      const last = latestBy.get(job.name);
      return {
        name: job.name, label: job.label, perCompany: job.perCompany, timeoutMinutes: job.timeoutMinutes,
        canRun: job.perCompany,
        lastRun: last ? presentRun(last) : null,
        lastSuccessAt: successBy.get(job.name)?.toISOString() ?? null,
      };
    }),
    runs: runs.map(presentRun),
    pagination: paginationMeta(total, pagination.page, pagination.pageSize),
  });
});

const runSchema = z.object({ job: z.string().trim().min(1).max(60) });

/**
 * "Run now" for the session's company only (triggeredBy MANUAL). The usual
 * lock applies: while the job is already running here the run is SKIPPED.
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "scheduler.manage", "COMPANY");
  const parsed = runSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose a job"));
  const job = getJob(parsed.data.job);
  if (!job) return jsonError("Unknown job", 404);
  if (!job.perCompany) return jsonError("This job runs for the whole platform and cannot be started from a company", 400);

  const summary = await runJob(job.name, { triggeredBy: "MANUAL", companyId: session.companyId });
  const run = summary.runs[0];
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SCHEDULED_JOB_RUN", entity: "ScheduledJobRun", entityId: run?.runId || undefined, meta: { job: job.name, status: run?.status ?? "FAILED" } });
  const row = run?.runId ? await db.scheduledJobRun.findFirst({ where: { id: run.runId, companyId: session.companyId } }) : null;
  return Response.json({ run: row ? presentRun(row) : null, status: run?.status ?? "FAILED", error: run?.error ?? null });
});
