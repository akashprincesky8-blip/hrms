import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { loadVisibleReport, requireReportsAccess } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

/**
 * GET  my snapshots of a saved report. A snapshot was produced with ITS
 * recipient's permissions, so only that recipient ever sees it — the
 * report's owner included (their own snapshots are listed like anyone's).
 */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth();
  await requireReportsAccess(session);
  const report = await loadVisibleReport(session, (await params).id);
  const now = new Date();
  const snapshots = await db.reportSnapshot.findMany({
    where: { reportId: report.id, companyId: session.companyId, runById: session.sub },
    select: { id: true, rowCount: true, generatedAt: true, expiresAt: true },
    orderBy: { generatedAt: "desc" }, take: 100,
  });
  return Response.json({ snapshots: snapshots.map((s) => ({ ...s, expired: s.expiresAt <= now })) });
});
