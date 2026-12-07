import { handle, requireAuth } from "@/lib/api";
import { buildReportRows, type ReportType } from "@/lib/reports";
import { currentMonth } from "@/lib/utils";

/**
 * GET /api/reports?month=YYYY-MM&type=attendance|late|overtime
 * Per-employee monthly summaries used by the Reports page and CSV export.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || currentMonth();
  const rawType = url.searchParams.get("type") || "attendance";
  const type: ReportType = ["attendance", "late", "overtime"].includes(rawType) ? (rawType as ReportType) : "attendance";

  const rows = await buildReportRows(session.companyId, month, type);
  return Response.json({ month, type, rows });
});
