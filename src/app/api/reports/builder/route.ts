import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { AGGREGATES, listDatasets, MAX_COLUMNS, MAX_FILTERS, RELATIVE_PRESETS, requireReportAccess, ROW_CAP, runReport } from "@/lib/report-builder";
import { csvResponse, limitSchema, parseConfig } from "../saved/_lib";

/**
 * Ad-hoc report builder (reports.build).
 *
 * GET   datasets, columns and filters THIS user may use; pay, bank and
 *       statutory fields are left out without the dataset's pay permission.
 * POST  { config, limit? } -> { columns, rows, truncated, ... }
 *       ?format=csv -> the whole result (up to the row cap) as CSV.
 *
 * Rows are always narrowed to what the runner may see (src/lib/report-builder.ts).
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  await requirePermission(session, "reports.build");
  const datasets = await listDatasets(session, "reports.build");
  return Response.json({ datasets, rowCap: ROW_CAP, maxColumns: MAX_COLUMNS, maxFilters: MAX_FILTERS, presets: RELATIVE_PRESETS, aggregates: AGGREGATES });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "reports.build");
  const body = (await req.json().catch(() => null)) as { config?: unknown; limit?: unknown } | null;
  if (!body || typeof body !== "object") return jsonError("Send the report configuration");
  const parsed = parseConfig(body.config);
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the report configuration"));
  const limit = limitSchema.safeParse(body.limit ?? undefined);
  if (!limit.success) return jsonError(`limit must be 1 to ${ROW_CAP}`);
  const config = parsed.data;
  const access = await requireReportAccess(session, config, "reports.build");
  const csv = new URL(req.url).searchParams.get("format") === "csv";
  const result = await runReport({ session, access, config, limit: csv ? ROW_CAP : limit.data });
  if (csv) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_EXPORTED", entity: "Report", meta: { dataset: config.dataset, rows: result.rowCount, columns: result.columns.length } });
    return csvResponse(result, config.dataset);
  }
  return Response.json(result);
});
