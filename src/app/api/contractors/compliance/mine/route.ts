import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { companyDay } from "@/lib/lifecycle";
import { CHALLAN_DUE_DAY, CHALLAN_KINDS, challanView, complianceOverview, requirePortalContractor, rosterSize } from "@/lib/contractor-compliance";

/**
 * The provider's own compliance (portal login, contractors.portal OWN): its
 * licences and their status, this month's deployed headcount against its CLRA
 * licence, the PF/ESI challans it owes and the ones it has submitted. The
 * provider id always comes from the session.
 */
export const GET = handle(async () => {
  const session = await requireAuth(["CONTRACTOR"]);
  await requireModule(session.companyId);
  const contractorId = await requirePortalContractor(session);
  const today = await companyDay(session.companyId);
  const overview = await complianceOverview(db, session.companyId, today, { contractorIds: [contractorId] });
  const row = overview.rows[0];
  const challans = await db.contractorChallan.findMany({ where: { companyId: session.companyId, contractorId }, orderBy: [{ month: "desc" }, { kind: "asc" }], take: 48 });
  const sizes = new Map<string, number>();
  for (const month of new Set(challans.map((c) => c.month))) sizes.set(month, (await rosterSize(db, session.companyId, month, [contractorId])).get(contractorId) ?? 0);
  return Response.json({
    today: overview.today, month: overview.month, dueDay: CHALLAN_DUE_DAY, kinds: CHALLAN_KINDS,
    contractor: row ? { id: row.contractor.id, name: row.contractor.name, isActive: row.contractor.isActive } : null,
    licences: (row?.licences ?? []).map((licence) => ({ ...licence, verifiedById: undefined })),
    headcount: row?.headcount ?? null,
    warnings: row?.warnings ?? [],
    challanGaps: row?.challanGaps ?? [],
    challans: challans.map((challan) => challanView(challan, { rosterSize: sizes.get(challan.month) ?? 0 })),
  });
});
