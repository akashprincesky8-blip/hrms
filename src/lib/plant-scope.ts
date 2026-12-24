import type { PermissionScope, Prisma, Role } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { lockKey } from "./db-lock";

/**
 * Plant (location) scoping.
 *
 * A user with no UserPlantAccess rows sees every plant of their company,
 * exactly as before plants existed. A user with rows sees only employees whose
 * `locationId` is one of those plants; employees with no location are then
 * hidden too (they are not at an allowed plant).
 *
 * ADMIN users are never limited: their rows are ignored, so an administrator
 * can always see (and fix) the whole company. The users API refuses to store
 * rows for administrators for the same reason.
 *
 * Plant filters only ever narrow. Combine them with `teamScope` (and any other
 * fragment) inside `AND`, never `OR`, so the result is the intersection.
 */

type PlantSession = { companyId: string; role: Role | string; sub: string; employeeId?: string | null };

// Per-request cache keyed on the session object (fresh on every request).
const plantCache = new WeakMap<object, Promise<string[] | null>>();

/** Plant ids the session may see, or null for "all plants". Fails closed: rows that point outside the company count as no plant. */
export function plantIdsFor(session: PlantSession): Promise<string[] | null> {
  if (session.role === "ADMIN") return Promise.resolve(null);
  let cached = plantCache.get(session);
  if (!cached) {
    cached = db.userPlantAccess
      .findMany({ where: { userId: session.sub }, select: { locationId: true, location: { select: { companyId: true } } } })
      .then((rows) => (rows.length ? rows.filter((row) => row.location.companyId === session.companyId).map((row) => row.locationId) : null));
    cached.catch(() => plantCache.delete(session));
    plantCache.set(session, cached);
  }
  return cached;
}

/** Prisma Employee where-fragment for the session's plants: `{}` when unrestricted. */
export async function plantEmployeeFilter(session: PlantSession): Promise<Prisma.EmployeeWhereInput> {
  const ids = await plantIdsFor(session);
  return ids ? { locationId: { in: ids } } : {};
}

/** Intersection of employee where-fragments; empty fragments are dropped. */
export function allOf(...fragments: Prisma.EmployeeWhereInput[]): Prisma.EmployeeWhereInput {
  const parts = fragments.filter((fragment) => Object.keys(fragment).length > 0);
  return parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { AND: parts };
}

/**
 * Serialise plant-master writes and plant-access changes per company: two
 * saves cannot claim one plant code, and deleting a plant cannot race a user
 * being limited to it (a cascade would silently widen that user to all plants).
 */
export function lockPlants(tx: Pick<Prisma.TransactionClient, "$executeRaw" | "$executeRawUnsafe" | "$queryRaw">, companyId: string) {
  return lockKey(tx, `plants:${companyId}`);
}

const NOBODY: Prisma.EmployeeWhereInput = { id: { in: [] } };

/**
 * Employee where-fragment for a permission scope (from `requirePermission`),
 * already intersected with the session's plant access. Always combine with
 * `companyId` as well.
 *
 *   OWN     – the user's own employee record
 *   TEAM    – the user and their direct reports (any role, unlike teamScope)
 *   PLANT   – the user's plants; a user without plant rows gets the plant of
 *             their own employee record, and nobody if they have none
 *   COMPANY – everyone, narrowed by plant access
 */
export async function scopedEmployeeWhere(session: PlantSession, scope: PermissionScope): Promise<Prisma.EmployeeWhereInput> {
  const me = session.employeeId ?? null;
  switch (scope) {
    case "NONE":
      return NOBODY;
    case "OWN":
      return me ? { id: me } : NOBODY;
    case "TEAM":
      return me ? allOf({ OR: [{ id: me }, { managerId: me }] }, await plantEmployeeFilter(session)) : NOBODY;
    case "PLANT": {
      const ids = await plantIdsFor(session);
      if (ids) return { locationId: { in: ids } };
      if (!me) return NOBODY;
      const own = await db.employee.findFirst({ where: { id: me, companyId: session.companyId }, select: { locationId: true } });
      return own?.locationId ? { locationId: own.locationId } : NOBODY;
    }
    case "COMPANY":
      return plantEmployeeFilter(session);
  }
}

/**
 * Indian state and union-territory codes (ISO 3166-2:IN) for the plant
 * master. State drives state-wise statutory rules (PT, LWF, minimum wages).
 */
export const INDIAN_STATES = [
  ["AN", "Andaman and Nicobar Islands"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"], ["AS", "Assam"],
  ["BR", "Bihar"], ["CG", "Chhattisgarh"], ["CH", "Chandigarh"], ["DH", "Dadra and Nagar Haveli and Daman and Diu"],
  ["DL", "Delhi"], ["GA", "Goa"], ["GJ", "Gujarat"], ["HP", "Himachal Pradesh"], ["HR", "Haryana"], ["JH", "Jharkhand"],
  ["JK", "Jammu and Kashmir"], ["KA", "Karnataka"], ["KL", "Kerala"], ["LA", "Ladakh"], ["LD", "Lakshadweep"],
  ["MH", "Maharashtra"], ["ML", "Meghalaya"], ["MN", "Manipur"], ["MP", "Madhya Pradesh"], ["MZ", "Mizoram"],
  ["NL", "Nagaland"], ["OD", "Odisha"], ["PB", "Punjab"], ["PY", "Puducherry"], ["RJ", "Rajasthan"], ["SK", "Sikkim"],
  ["TN", "Tamil Nadu"], ["TR", "Tripura"], ["TS", "Telangana"], ["UK", "Uttarakhand"], ["UP", "Uttar Pradesh"], ["WB", "West Bengal"],
] as const;

export const INDIAN_STATE_CODES: ReadonlySet<string> = new Set(INDIAN_STATES.map(([code]) => code));

// Older or alternative spellings still in common use, mapped to the codes above.
const STATE_ALIASES: Record<string, string> = { CT: "CG", OR: "OD", UT: "UK", TG: "TS", DD: "DH", DN: "DH" };

/** Canonical state code, or null when the value is not an Indian state/UT code. */
export function normalizeStateCode(value: string): string | null {
  const code = value.trim().toUpperCase();
  const canonical = STATE_ALIASES[code] ?? code;
  return INDIAN_STATE_CODES.has(canonical) ? canonical : null;
}

/**
 * Employees an approver may see or act on: the manager's team (managers) AND
 * the plants the user may access (plant-restricted HR/admin). Apply it to list
 * queries and to id lookups alike.
 */
export async function approverEmployeeWhere(session: PlantSession & { role: string; employeeId?: string | null }): Promise<Prisma.EmployeeWhereInput> {
  const team: Prisma.EmployeeWhereInput = session.role !== "MANAGER" ? {} : !session.employeeId ? { id: { in: [] } } : { OR: [{ id: session.employeeId }, { managerId: session.employeeId }] };
  return allOf(team, await plantEmployeeFilter(session));
}

/**
 * Whole-company operations (payroll run, Tally journal, statutory rules) are
 * refused for users limited to some plants: they would act on plants outside
 * their access.
 */
export async function assertCompanyWide(session: PlantSession, what = "This action"): Promise<void> {
  if (await plantIdsFor(session)) throw new ApiError(403, `${what} covers the whole company; your access is limited to some plants`);
}
