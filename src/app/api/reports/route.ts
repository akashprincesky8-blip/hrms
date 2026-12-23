import { teamScope } from "@/lib/workforce";
import { allOf, plantEmployeeFilter } from "@/lib/plant-scope";
import { handle, requireAuth } from "@/lib/api";
import { buildReportRows, type ReportType } from "@/lib/reports";
import { currentMonth } from "@/lib/utils";
import { validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";

/**
 * GET /api/reports?month=YYYY-MM&type=attendance|late|overtime
 * Per-employee monthly summaries used by the Reports page and CSV export.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return Response.json({ error: "month must be a valid YYYY-MM value" }, { status: 400 });
  const rawType = url.searchParams.get("type") || "attendance";
  const type: ReportType = ["attendance", "late", "overtime"].includes(rawType) ? (rawType as ReportType) : "attendance";

  // Team and plant limits intersect (a user limited to plants never sees other plants' rows).
  const rows = await buildReportRows(session.companyId, month, type, allOf(teamScope(session), await plantEmployeeFilter(session)));
  return Response.json({ month, type, rows });
});
