import { createHash, timingSafeEqual } from "node:crypto";
import { handle, jsonError } from "@/lib/api";
import { dispatchPendingPush } from "@/lib/push";
import { getJob, runAll, runJob, type JobRunSummary } from "@/lib/jobs";

export const dynamic = "force-dynamic";
// Platforms that honour it (Vercel) let the run take up to five minutes.
export const maxDuration = 300;

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Scheduler entry point for an external cron (see docs/SCHEDULER.md).
 * Bearer CRON_SECRET (24+ characters) like the older per-task endpoints.
 * Runs every registered job, or only ?job=name. Every job is idempotent and
 * locked per company, so calling this more often than planned is safe.
 * The response carries counts only: no company or person details.
 *
 * GET is accepted too because Vercel Cron calls with GET (sending the same
 * bearer header).
 */
async function run(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET ?? "";
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError("Unauthorized", 401);
  const name = new URL(req.url).searchParams.get("job")?.trim();
  if (name && !getJob(name)) return jsonError("Unknown job", 404);
  const now = new Date();
  const summaries: JobRunSummary[] = name ? [await runJob(name, { triggeredBy: "CRON", now })] : await runAll(now);
  // Notifications created by the jobs: push them now (handle() only does this for non-GET).
  if (req.method === "GET") void dispatchPendingPush();
  return Response.json({
    ranAt: now.toISOString(),
    jobs: summaries.map(({ job, companies, success, failed, skipped }) => ({ job, companies, success, failed, skipped })),
  });
}

export const POST = handle(run);
export const GET = handle(run);
