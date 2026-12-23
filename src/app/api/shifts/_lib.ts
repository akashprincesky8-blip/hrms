/**
 * Helpers shared by the shift routes (rotations, roster, swaps). Not a route
 * file: Next.js only treats route.ts as an endpoint.
 */
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, requireAuth } from "@/lib/api";
import { allOf, plantEmployeeFilter, plantIdsFor } from "@/lib/plant-scope";
import { teamScope } from "@/lib/workforce";
import { getCompanySettings } from "@/lib/attendance";
import { dateOnlyInTimeZone } from "@/lib/utils";

export type Session = Awaited<ReturnType<typeof requireAuth>>;

/** Far end for open-ended ranges in payroll-lock checks. */
export const OPEN_END = new Date(Date.UTC(2999, 11, 31));

export async function companyTodayFor(companyId: string) {
  const settings = await getCompanySettings(companyId);
  return { settings, today: dateOnlyInTimeZone(new Date(), settings.timezone) };
}

/** Employees the session may see on the roster: plant access, then the manager's team; employees see only themself. */
export async function rosterEmployeeWhere(session: Session): Promise<Prisma.EmployeeWhereInput> {
  if (!["ADMIN", "HR", "MANAGER"].includes(session.role)) return { companyId: session.companyId, id: session.employeeId ?? "__none__" };
  return { companyId: session.companyId, AND: [allOf(teamScope(session), await plantEmployeeFilter(session))] };
}

/** Employees an ADMIN/HR session may change shifts for (plant access applied). */
export async function manageableEmployeeWhere(session: Session): Promise<Prisma.EmployeeWhereInput> {
  return { companyId: session.companyId, AND: [allOf(teamScope(session), await plantEmployeeFilter(session))] };
}

/** A plant id must be a location of the company, and one the session may use. */
export async function assertPlant(session: Session, locationId: string | null | undefined) {
  if (!locationId) return;
  if ((await db.location.count({ where: { id: locationId, companyId: session.companyId } })) !== 1) throw new ApiError(400, "The plant does not belong to this company");
  const allowed = await plantIdsFor(session);
  if (allowed && !allowed.includes(locationId)) throw new ApiError(403, "You do not have access to that plant");
}

/** A shift type may be used at a plant when it is company-wide or of that plant. */
export function shiftFitsPlant(shift: { locationId: string | null }, plantId: string | null | undefined) {
  return !shift.locationId || shift.locationId === plantId;
}
