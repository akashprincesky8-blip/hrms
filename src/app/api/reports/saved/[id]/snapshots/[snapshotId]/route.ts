import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { csvUsesPay, requireReportAccess, storedConfig } from "@/lib/report-builder";
import { csvTextResponse, requireReportsAccess } from "../../../_lib";

type Ctx = { params: Promise<{ id: string; snapshotId: string }> };

/**
 * GET  download a snapshot as CSV. Only its recipient (runById) may, and only
 * while they can still see the report's data: 404 for anyone else, 410 once
 * it expired. The report's owner is no exception — a recipient's snapshot
 * may hold rows the owner may not see.
 */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth();
  await requireReportsAccess(session);
  const { id, snapshotId } = await params;
  const snapshot = await db.reportSnapshot.findFirst({
    where: { id: snapshotId, reportId: id, companyId: session.companyId },
    include: { report: { select: { id: true, name: true, dataset: true, configJson: true, companyId: true } } },
  });
  if (!snapshot || snapshot.runById !== session.sub || snapshot.report.companyId !== session.companyId) return jsonError("Snapshot not found", 404);
  if (snapshot.expiresAt <= new Date()) return jsonError("This snapshot has expired", 410);
  // Access is re-checked now: losing the permission also ends access to old copies.
  const config = storedConfig(snapshot.report.dataset, snapshot.report.configJson);
  if (!config) return jsonError("This saved report no longer matches the report builder", 409);
  const access = await requireReportAccess(session, config, "reports.view");
  if (access.payScope === "NONE" && csvUsesPay(snapshot.content)) return jsonError("You do not have permission to see the pay fields in this snapshot", 403);
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_SNAPSHOT_DOWNLOADED", entity: "ReportSnapshot", entityId: snapshot.id, meta: { reportId: id, rows: snapshot.rowCount } });
  const day = snapshot.generatedAt.toISOString().slice(0, 10);
  return csvTextResponse(snapshot.content, `${snapshot.report.name}-${day}`);
});
