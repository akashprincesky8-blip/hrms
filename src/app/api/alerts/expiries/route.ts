import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { companyToday } from "@/lib/approvals";
import { managedPlantIds } from "@/lib/training";
import { collectExpiries, companyAlertPolicy, EXPIRY_KIND_LABELS, EXPIRY_KINDS, type ExpiryKind } from "@/lib/expiry-alerts";

/**
 * Expiring and expired documents, training certificates, skill
 * certifications and contractor licences (alerts.view), narrowed to the
 * viewer's plants. Filters: kind, status (EXPIRED | DUE), locationId.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "alerts.view", "PLANT");
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || "";
  const status = url.searchParams.get("status") || "";
  const locationId = url.searchParams.get("locationId") || "";
  if (kind && !(EXPIRY_KINDS as readonly string[]).includes(kind)) return jsonError(`kind must be one of ${EXPIRY_KINDS.join(", ")}`);
  if (status && status !== "EXPIRED" && status !== "DUE") return jsonError("status must be EXPIRED or DUE");

  const plants = await managedPlantIds(session, scope);
  const scopedPlants = locationId ? (plants && !plants.includes(locationId) ? [] : [locationId]) : plants;
  const employeeWhere = allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope), ...(locationId ? [{ locationId }] : []));
  const [on, policy] = await Promise.all([companyToday(db, session.companyId), companyAlertPolicy(db, session.companyId)]);
  let items = await collectExpiries(db, session.companyId, { on, policy, scope: { employeeWhere, plantIds: scopedPlants, kinds: kind ? [kind as ExpiryKind] : undefined } });
  // A plant filter shows only that plant's licences, not the plant-less ones.
  if (locationId) items = items.filter((i) => i.kind !== "CONTRACTOR_LICENCE" || i.locationId === locationId);
  if (status) items = items.filter((i) => i.status === status);
  const locations = await db.location.findMany({ where: { companyId: session.companyId, ...(plants ? { id: { in: plants } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  return Response.json({
    on: on.toISOString().slice(0, 10),
    policy,
    items: items.map(({ employee, ...item }) => ({ ...item, employee: employee ? { ...employee, userId: undefined } : null })),
    summary: {
      expired: items.filter((i) => i.status === "EXPIRED").length,
      due: items.filter((i) => i.status === "DUE").length,
      byKind: EXPIRY_KINDS.map((k) => ({ kind: k, label: EXPIRY_KIND_LABELS[k], expired: items.filter((i) => i.kind === k && i.status === "EXPIRED").length, due: items.filter((i) => i.kind === k && i.status === "DUE").length })),
    },
    kinds: EXPIRY_KINDS.map((k) => ({ value: k, label: EXPIRY_KIND_LABELS[k] })),
    locations,
  });
});
