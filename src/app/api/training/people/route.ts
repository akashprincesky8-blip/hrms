import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { optionalAccess } from "../_lib";

/**
 * Pick-list for assigning (training.manage scope) and nominating
 * (training.nominate scope): current employees, each marked with how the
 * viewer may put them on a programme.
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const [manage, nominate] = await Promise.all([optionalAccess(session, "training.manage"), optionalAccess(session, "training.nominate")]);
  if (!manage && !nominate) await requirePermission(session, "training.nominate", "OWN");
  const select = { id: true, employeeCode: true, firstName: true, lastName: true, locationId: true, departmentId: true } as const;
  const where = (fragment: object) => ({ AND: [{ companyId: session.companyId, status: { not: "EXITED" as const } }, fragment] });
  const [direct, nominated] = await Promise.all([
    manage ? db.employee.findMany({ where: where(manage.employees), select, orderBy: { employeeCode: "asc" }, take: 20000 }) : Promise.resolve([]),
    nominate ? db.employee.findMany({ where: where(nominate.employees), select, orderBy: { employeeCode: "asc" }, take: 20000 }) : Promise.resolve([]),
  ]);
  const directIds = new Set(direct.map((e) => e.id));
  const people = [
    ...direct.map((e) => ({ ...e, mode: "ASSIGN" as const })),
    ...nominated.filter((e) => !directIds.has(e.id) && e.id !== session.employeeId).map((e) => ({ ...e, mode: "NOMINATE" as const })),
  ].sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
  return Response.json({ people });
});
