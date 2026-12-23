/**
 * Shared by the separation routes (not a route file). Who may see which
 * separations: ADMIN/HR every employee of their plants, MANAGER themself and
 * their direct reports (within their plants), everyone else only their own.
 */
import type { Prisma } from "@prisma/client";
import { teamScope } from "@/lib/workforce";
import { allOf, plantEmployeeFilter } from "@/lib/plant-scope";

type Session = { companyId: string; role: string; sub: string; employeeId?: string | null };

export const isHr = (session: { role: string }) => session.role === "ADMIN" || session.role === "HR";

export async function visibleEmployees(session: Session): Promise<Prisma.EmployeeWhereInput> {
  const plant = await plantEmployeeFilter(session);
  if (isHr(session)) return allOf({ companyId: session.companyId }, plant);
  if (session.role === "MANAGER") return allOf({ companyId: session.companyId }, teamScope(session), plant);
  return session.employeeId ? { companyId: session.companyId, id: session.employeeId } : { id: { in: [] } };
}

export const employeeSelect = {
  id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfJoining: true, dateOfLeaving: true, noticePeriodDays: true, userId: true,
  department: { select: { id: true, name: true } }, designation: { select: { id: true, title: true } }, location: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;
