import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { companyDay } from "@/lib/lifecycle";
import { CHALLAN_KINDS, CLRA_MIN_WORKERS, EXPIRING_DAYS, LICENCE_KINDS, LICENCE_KIND_LABELS, complianceOverview, requireComplianceStaff } from "@/lib/contractor-compliance";

/**
 * Contractor compliance dashboard (contractors.manage or contractors.compliance):
 * per provider licence status, this month's headcount against CLRA licences,
 * missing PF/ESI challans and warnings. ?days= (expiring window), ?threshold=
 * (CLRA applicability, default 20 workers), ?contractorId=.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const params = new URL(req.url).searchParams;
  const days = params.get("days") ? Number(params.get("days")) : EXPIRING_DAYS;
  const threshold = params.get("threshold") ? Number(params.get("threshold")) : CLRA_MIN_WORKERS;
  if (!Number.isInteger(days) || days < 1 || days > 365) return jsonError("days must be 1 to 365");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 10000) return jsonError("threshold must be 1 to 10000");
  const contractorId = params.get("contractorId");
  const today = await companyDay(session.companyId);
  const overview = await complianceOverview(db, session.companyId, today, { days, threshold, contractorIds: contractorId ? [contractorId] : undefined });
  if (contractorId && !overview.rows.length) return jsonError("Contractor not found", 404);
  const plants = await db.location.findMany({ where: { companyId: session.companyId, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  return Response.json({
    ...overview,
    plants,
    licenceKinds: LICENCE_KINDS.map((value) => ({ value, label: LICENCE_KIND_LABELS[value] })),
    challanKinds: CHALLAN_KINDS,
    totals: {
      contractors: overview.rows.length,
      action: overview.rows.filter((row) => row.status === "ACTION").length,
      breaches: overview.rows.reduce((n, row) => n + row.breaches.length, 0),
      expired: overview.rows.reduce((n, row) => n + row.licences.filter((l) => l.status === "EXPIRED").length, 0),
      expiring: overview.rows.reduce((n, row) => n + row.licences.filter((l) => l.status === "EXPIRING").length, 0),
      missingChallans: overview.rows.reduce((n, row) => n + row.challanGaps.length, 0),
      pendingChallans: overview.rows.reduce((n, row) => n + row.pendingChallans, 0),
    },
  });
});
