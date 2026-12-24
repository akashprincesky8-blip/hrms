/**
 * Shared by the separation routes (not a route file). Who may see and act on
 * which separations, from the permission catalogue (src/lib/permissions.ts):
 *
 *   separations.view        lists and case detail (default: ADMIN/HR the
 *                           company, MANAGER themself and direct reports,
 *                           EMPLOYEE their own)
 *   separations.initiate    start a termination / retirement / end of
 *                           contract..., change notice terms, withdraw a case
 *   separations.absconding  open an absconding case, record notices, declare
 *   separations.relieve     relieve an employee at the end of notice
 *
 * Every scope is intersected with approverEmployeeWhere (a manager's own team,
 * a plant-limited user's plants), so lists and id lookups agree. The defaults
 * equal the earlier role checks.
 */
import type { Prisma } from "@prisma/client";
import { requirePermission, type Permission } from "@/lib/permissions";
import { allOf, approverEmployeeWhere, scopedEmployeeWhere } from "@/lib/plant-scope";

type Session = { companyId: string; role: string; sub: string; employeeId?: string | null };
type PermissionSession = Parameters<typeof requirePermission>[0];

export const isHr = (session: { role: string }) => session.role === "ADMIN" || session.role === "HR";

/** Employees whose separations the session may handle under `permission` (403 without it). */
export async function employeesFor(session: Session, permission: Permission): Promise<Prisma.EmployeeWhereInput> {
  const scope = await requirePermission(session as PermissionSession, permission);
  return allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope), await approverEmployeeWhere(session));
}

/** Employees whose separations the session may see (separations.view). */
export function visibleEmployees(session: Session): Promise<Prisma.EmployeeWhereInput> {
  return employeesFor(session, "separations.view");
}

export const employeeSelect = {
  id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfJoining: true, dateOfLeaving: true, noticePeriodDays: true, userId: true,
  department: { select: { id: true, name: true } }, designation: { select: { id: true, title: true } }, location: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;
