import { createHash, timingSafeEqual } from "node:crypto";
import { handle, jsonError } from "@/lib/api";
import { runJob } from "@/lib/jobs";

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Legacy scheduled entry point for HR task reminders (protect with a long
 * random CRON_SECRET as a bearer token), kept for crons that still call it.
 * The work is the scheduler's `task-reminders` job
 * (src/lib/jobs/task-reminders.ts) run for every active company: suspended
 * companies are skipped, each run is recorded like any other job run, and a
 * reminder is claimed by clearing `reminderAt`, so this endpoint and
 * /api/cron/run can never send the same reminder twice. Only counts are
 * returned.
 */
export const POST = handle(async (req) => {
  const secret = process.env.CRON_SECRET ?? "";
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError("Unauthorized", 401);
  const summary = await runJob("task-reminders", { triggeredBy: "CRON" });
  const sent = summary.runs.reduce((total, run) => total + (typeof run.result?.sent === "number" ? run.result.sent : 0), 0);
  return Response.json({ sent, companies: summary.companies, failed: summary.failed, skipped: summary.skipped });
});
