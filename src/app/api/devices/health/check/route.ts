import { createHash, timingSafeEqual } from "node:crypto";
import { handle, jsonError } from "@/lib/api";
import { runJob } from "@/lib/jobs";

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Legacy scheduled offline check (bearer CRON_SECRET, like
 * /api/tasks/reminders), kept for crons that still call it. The work is the
 * scheduler's `device-health` job (src/lib/jobs/device-health.ts) run for
 * every active company, so the two entry points can never drift apart and
 * each run is recorded like any other job run. ADMIN/HR are notified once
 * per outage. Only counts are returned.
 */
export const POST = handle(async (req) => {
  const secret = process.env.CRON_SECRET ?? "";
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError("Unauthorized", 401);
  const summary = await runJob("device-health", { triggeredBy: "CRON" });
  const sum = (field: string) => summary.runs.reduce((total, run) => total + (typeof run.result?.[field] === "number" ? (run.result[field] as number) : 0), 0);
  return Response.json({
    checked: sum("checked"),
    alerted: sum("alerted"),
    recovered: sum("recovered"),
    companies: summary.companies,
    failed: summary.failed,
    skipped: summary.skipped,
  });
});
