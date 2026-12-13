/**
 * Leave opening-balance computation — used when a balance row is first
 * created for an employee/leave-type/year (lazy accrual on first use).
 * Pure functions, unit-tested in tests/leave.test.ts.
 */

export interface LeaveTypeLike {
  annualQuota: number;
  accrualPerMonth: number;
  isCarryForward: boolean;
  maxCarryForward: number;
}

export interface PriorBalanceLike {
  entitled: number;
  carriedForward: number;
  used: number;
  pending: number;
}

/**
 * Entitlement for a fresh balance in `year`:
 * - monthly accrual (when configured): accrued from the joining month
 *   through December, capped at the annual quota. Employees who joined
 *   before the year start the year with the full quota.
 * - otherwise: the full annual quota.
 */
export function openingEntitlement(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
): number {
  if (!(leaveType.accrualPerMonth > 0)) return leaveType.annualQuota;
  const joiningYear = dateOfJoining.getUTCFullYear();
  if (joiningYear < year) return leaveType.annualQuota;
  if (joiningYear > year) return 0;
  const monthsAccrued = 12 - dateOfJoining.getUTCMonth(); // joining month counts
  return Math.min(leaveType.annualQuota, leaveType.accrualPerMonth * monthsAccrued);
}

/**
 * Days carried into `year` from the prior year's unused balance, honouring
 * the leave type's carry-forward switch and cap. Pending requests from the
 * prior year are deducted so they are not double-granted.
 */
export function openingCarriedForward(
  leaveType: LeaveTypeLike,
  prior: PriorBalanceLike | null | undefined,
): number {
  if (!leaveType.isCarryForward || !prior) return 0;
  const unused = prior.entitled + prior.carriedForward - prior.used - prior.pending;
  const carried = Math.max(0, unused);
  return leaveType.maxCarryForward > 0 ? Math.min(carried, leaveType.maxCarryForward) : carried;
}

export function computeOpeningBalance(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
  prior: PriorBalanceLike | null | undefined,
): { entitled: number; carriedForward: number } {
  return {
    entitled: openingEntitlement(leaveType, year, dateOfJoining),
    carriedForward: openingCarriedForward(leaveType, prior),
  };
}

/**
 * Opening balance for `year`, rebuilding missing earlier years. Balance rows
 * are created lazily on the first application of a year, so a year with no
 * row means no leave was applied for: its unused entitlement must still
 * carry forward. `firstYear` is the earliest year that may accrue (the later
 * of the joining year and the year the leave type was created).
 */
export function resolveOpeningBalance(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
  rowsByYear: Map<number, PriorBalanceLike>,
  firstYear = dateOfJoining.getUTCFullYear(),
): { entitled: number; carriedForward: number } {
  return computeOpeningBalance(leaveType, year, dateOfJoining, priorBalance(leaveType, year, dateOfJoining, rowsByYear, firstYear));
}

function priorBalance(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
  rowsByYear: Map<number, PriorBalanceLike>,
  firstYear: number,
): PriorBalanceLike | null {
  const priorYear = year - 1;
  if (!leaveType.isCarryForward || priorYear < firstYear) return null;
  const row = rowsByYear.get(priorYear);
  if (row) return row;
  const opening = resolveOpeningBalance(leaveType, priorYear, dateOfJoining, rowsByYear, firstYear);
  return { ...opening, used: 0, pending: 0 };
}

/**
 * Leave types every new organization starts with, so the Leave module works
 * on day one. HR can edit or add types in Settings -> Leave types.
 */
export const DEFAULT_LEAVE_TYPES = [
  { name: "Casual Leave", code: "CL", annualQuota: 12, isCarryForward: false, maxCarryForward: 0, requiresDocument: false },
  { name: "Earned Leave", code: "EL", annualQuota: 15, isCarryForward: true, maxCarryForward: 15, requiresDocument: false },
  { name: "Sick Leave", code: "SL", annualQuota: 7, isCarryForward: false, maxCarryForward: 0, requiresDocument: true },
] as const;
