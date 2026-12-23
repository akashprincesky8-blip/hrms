import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { logError } from "@/lib/logger";
import { companyToday } from "@/lib/approvals";
import { sendExpiryAlerts } from "@/lib/expiry-alerts";

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Scheduled expiry alerts (bearer CRON_SECRET, like /api/devices/health/check).
 * Runs every active company for its own calendar date; safe to call as often
 * as wanted (each item is alerted once per window). A company that fails is
 * logged and skipped so the others still run. Only counts are returned.
 */
export const POST = handle(async (req) => {
  const secret = process.env.CRON_SECRET ?? "";
  const given = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError("Unauthorized", 401);
  const companies = await db.company.findMany({ where: { isSuspended: false }, select: { id: true }, orderBy: { id: "asc" } });
  let items = 0, alerted = 0, notifications = 0, failed = 0;
  for (const company of companies) {
    try {
      const result = await sendExpiryAlerts(db, company.id, await companyToday(db, company.id));
      items += result.items; alerted += result.alerted; notifications += result.notifications;
    } catch (error) {
      failed++;
      logError("expiry-alerts", error, { companyId: company.id });
    }
  }
  return Response.json({ companies: companies.length, items, alerted, notifications, failed });
});
