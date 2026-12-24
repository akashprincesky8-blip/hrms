import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { employeesInScope, safetyAccess } from "@/lib/safety";

/**
 * Employees the viewer may name on an incident (active only; ?q= searches
 * name or code):
 *   purpose=injured  within the viewer's safety employee scope (an employee: themself)
 *   purpose=owner    within safety.incidents.manage (action owners)
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const purpose = url.searchParams.get("purpose") || "injured";
  if (purpose !== "injured" && purpose !== "owner") return jsonError("purpose must be injured or owner");
  const access = await safetyAccess(session);
  let scope = access.peopleScope;
  if (purpose === "owner") scope = await requirePermission(session, "safety.incidents.manage", "PLANT");
  else if (scope === "NONE") {
    await requirePermission(session, "safety.incidents.report", "OWN");
    scope = "OWN";
  }
  const rows = await employeesInScope(session, scope, { q: url.searchParams.get("q") ?? "", take: 30 });
  return Response.json({
    employees: rows.map((e) => ({ id: e.id, code: e.employeeCode, name: [e.firstName, e.lastName].filter(Boolean).join(" ").trim(), plant: e.location?.name ?? null })),
  });
});
