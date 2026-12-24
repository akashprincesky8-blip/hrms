import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { companyToday } from "@/lib/approvals";
import { requirePermission } from "@/lib/permissions";
import { parseDateOnly } from "@/lib/utils";
import { incidentSummary, safetyAccess } from "@/lib/safety";

/**
 * Summary tiles for the incidents in view that happened in [from, to]
 * (YYYY-MM-DD, default: this calendar year to date), optionally one plant:
 * counts by type, severity and status, lost days, lost-time injuries,
 * reportable incidents not yet reported, and actions overdue today.
 * LTIFR is returned only when the caller passes `manHours` for the period;
 * man-hours are never estimated.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const access = await safetyAccess(session);
  if (access.viewScope === "NONE" && access.manageScope === "NONE") await requirePermission(session, "safety.incidents.view", "OWN");
  const url = new URL(req.url);
  const today = await companyToday(db, session.companyId);
  const fromRaw = url.searchParams.get("from")?.trim() || "";
  const toRaw = url.searchParams.get("to")?.trim() || "";
  const from = fromRaw ? parseDateOnly(fromRaw) : new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  const to = toRaw ? parseDateOnly(toRaw) : today;
  if (!from || !to) return jsonError("from and to must be dates (YYYY-MM-DD)");
  if (from > to) return jsonError("from must not be after to");
  const manHoursRaw = url.searchParams.get("manHours")?.trim() || "";
  const manHours = manHoursRaw ? Number(manHoursRaw) : null;
  if (manHours !== null && (!Number.isFinite(manHours) || manHours <= 0 || manHours > 1e12)) return jsonError("manHours must be a positive number");
  const locationId = url.searchParams.get("locationId")?.trim() || "";
  const where = locationId ? { AND: [access.where, { locationId }] } : access.where;
  const summary = await incidentSummary(where, { from, to, today, manHours });
  return Response.json({ period: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) }, summary });
});
