import type { Prisma } from "@prisma/client";

/**
 * Leave balances.
 *
 * Opening balances are computed when a balance row is first created for an
 * employee/leave-type/year (lazily on first use, or by the leave-year-end
 * job). The pure functions are unit-tested in tests/leave.test.ts; the
 * transaction helpers at the end keep stored rows consistent:
 *
 *  - Carry-forward: a year's `carriedForward` is derived from the prior
 *    year's row. Whenever a balance changes (apply, approve, reject, cancel,
 *    comp-off credit or expiry, encashment) `recomputeCarryForward` refreshes
 *    the later years so unused days are never granted twice.
 *  - Accrual mode: ANNUAL (default, today's behaviour) credits the year's
 *    quota up front, prorated by `accrualPerMonth` for mid-year joiners.
 *    MONTHLY credits `accrualPerMonth` for each completed month of the year
 *    (the joining month counts), capped at the annual quota; the stored
 *    `entitled` is raised to the accrued figure whenever the balance is read
 *    for an application, a carry-forward or the year end.
 *  - Comp-off credits (CompOffCredit rows) are consumed oldest first when
 *    comp-off leave is approved and lapse after their `expiresOn` date
 *    (comp-off-expiry job). Comp-off days credited before credits were
 *    tracked have no credit row and never expire.
 *  - Sandwich rule (per leave type, off by default): week-offs and holidays
 *    strictly between two leave days of one request are charged as leave.
 */

export type AccrualMode = "ANNUAL" | "MONTHLY";
export const ACCRUAL_MODES: readonly AccrualMode[] = ["ANNUAL", "MONTHLY"];

export interface LeaveTypeLike {
  annualQuota: number;
  accrualPerMonth: number;
  isCarryForward: boolean;
  maxCarryForward: number;
  /** ANNUAL when absent. */
  accrualMode?: AccrualMode | string | null;
}

export interface PriorBalanceLike {
  entitled: number;
  carriedForward: number;
  used: number;
  pending: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const DAY_MS = 86_400_000;
const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/**
 * Entitlement for a balance in `year`:
 * - ANNUAL with monthly accrual configured: accrued from the joining month
 *   through December, capped at the annual quota. Employees who joined
 *   before the year start the year with the full quota.
 * - ANNUAL otherwise: the full annual quota.
 * - MONTHLY: see `monthlyAccrued` (depends on `asOf`, default now).
 */
export function openingEntitlement(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
  asOf: Date = new Date(),
): number {
  if (leaveType.accrualMode === "MONTHLY") return monthlyAccrued(leaveType, year, dateOfJoining, asOf);
  if (!(leaveType.accrualPerMonth > 0)) return leaveType.annualQuota;
  const joiningYear = dateOfJoining.getUTCFullYear();
  if (joiningYear < year) return leaveType.annualQuota;
  if (joiningYear > year) return 0;
  const monthsAccrued = 12 - dateOfJoining.getUTCMonth(); // joining month counts
  return Math.min(leaveType.annualQuota, leaveType.accrualPerMonth * monthsAccrued);
}

/**
 * MONTHLY accrual: `accrualPerMonth` for each month of `year` completed by
 * `asOf` (a past year counts all 12), starting from the joining month when
 * the employee joined in `year` (the joining month counts, as for ANNUAL
 * proration). Capped at the annual quota.
 */
export function monthlyAccrued(leaveType: LeaveTypeLike, year: number, dateOfJoining: Date, asOf: Date): number {
  const joiningYear = dateOfJoining.getUTCFullYear();
  if (joiningYear > year) return 0;
  const firstMonth = joiningYear === year ? dateOfJoining.getUTCMonth() : 0;
  const asOfYear = asOf.getUTCFullYear();
  const completed = asOfYear > year ? 12 : asOfYear < year ? 0 : asOf.getUTCMonth();
  const months = Math.max(0, completed - firstMonth);
  return round2(Math.min(leaveType.annualQuota, Math.max(0, leaveType.accrualPerMonth) * months));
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
  asOf: Date = new Date(),
): { entitled: number; carriedForward: number } {
  return {
    entitled: openingEntitlement(leaveType, year, dateOfJoining, asOf),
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
  asOf: Date = new Date(),
): { entitled: number; carriedForward: number } {
  return computeOpeningBalance(leaveType, year, dateOfJoining, priorBalance(leaveType, year, dateOfJoining, rowsByYear, firstYear, asOf), asOf);
}

function priorBalance(
  leaveType: LeaveTypeLike,
  year: number,
  dateOfJoining: Date,
  rowsByYear: Map<number, PriorBalanceLike>,
  firstYear: number,
  asOf: Date,
): PriorBalanceLike | null {
  const priorYear = year - 1;
  if (!leaveType.isCarryForward || priorYear < firstYear) return null;
  const row = rowsByYear.get(priorYear);
  if (row) return row;
  const opening = resolveOpeningBalance(leaveType, priorYear, dateOfJoining, rowsByYear, firstYear, asOf);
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

// ---------- Day counting ----------

/**
 * Days a request is charged, from the working days in its range (in date
 * order). Half-day requests are 0.5 when the day is a working day. With the
 * sandwich rule, every day from the first to the last working day counts:
 * week-offs and holidays strictly between two leave days become leave days.
 */
export function chargeableLeaveDays(workingDays: Date[], options: { sandwichRule?: boolean; isHalfDay?: boolean }): number {
  if (!workingDays.length) return 0;
  if (options.isHalfDay) return 0.5;
  if (!options.sandwichRule || workingDays.length < 2) return workingDays.length;
  return Math.round((utcDay(workingDays[workingDays.length - 1]) - utcDay(workingDays[0])) / DAY_MS) + 1;
}

// ---------- Stored balances (inside a transaction) ----------

type Tx = Prisma.TransactionClient;

export interface LeaveTypeRecord {
  id: string;
  annualQuota: unknown;
  accrualPerMonth: unknown;
  isCarryForward: boolean;
  maxCarryForward: unknown;
  accrualMode?: string | null;
}

export interface BalanceRowLike { year: number; entitled: unknown; carriedForward: unknown; used: unknown; pending: unknown }

/** Prisma row (Decimals) -> the numbers the pure functions use. */
export function leaveTypeTerms(type: Omit<LeaveTypeRecord, "id">): LeaveTypeLike {
  return {
    annualQuota: Number(type.annualQuota),
    accrualPerMonth: Number(type.accrualPerMonth),
    isCarryForward: type.isCarryForward,
    maxCarryForward: Number(type.maxCarryForward),
    accrualMode: type.accrualMode ?? "ANNUAL",
  };
}

export function balanceRowsByYear(rows: BalanceRowLike[]): Map<number, PriorBalanceLike> {
  return new Map<number, PriorBalanceLike>(
    rows.map((b) => [b.year, { entitled: Number(b.entitled), carriedForward: Number(b.carriedForward), used: Number(b.used), pending: Number(b.pending) }]),
  );
}

/**
 * Earliest year a balance can accrue: the joining year, but never before the
 * employee was added to Nypun HRMS (earlier years were tracked elsewhere).
 */
export function firstAccrualYear(employee: { dateOfJoining: Date; createdAt: Date } | null, year: number): number {
  if (!employee) return year;
  return Math.max(employee.dateOfJoining.getUTCFullYear(), employee.createdAt.getUTCFullYear());
}

/** Available days of a balance row. */
export function availableOf(row: { entitled: unknown; carriedForward: unknown; used: unknown; pending: unknown }): number {
  return round2(Number(row.entitled) + Number(row.carriedForward) - Number(row.used) - Number(row.pending));
}

/**
 * MONTHLY accrual: what a stored row's entitlement should be as of `asOf`.
 * Only ever raises the stored figure (accrual never goes backwards, and HR
 * edits to a type apply to balances opened after the change).
 */
export function syncedEntitled(terms: LeaveTypeLike, year: number, dateOfJoining: Date, stored: number, asOf: Date): number {
  if (terms.accrualMode !== "MONTHLY") return stored;
  return Math.max(stored, monthlyAccrued(terms, year, dateOfJoining, asOf));
}

/**
 * The employee's balance row for a leave type and year, opened like a first
 * application would (accrual proration and carry-forward from the prior
 * year). A MONTHLY row's entitlement is brought up to date as of `asOf`.
 */
export async function ensureLeaveBalance(tx: Tx, employeeId: string, type: LeaveTypeRecord, year: number, asOf: Date = new Date()) {
  const terms = leaveTypeTerms(type);
  const [employee, rows] = await Promise.all([
    tx.employee.findUnique({ where: { id: employeeId }, select: { dateOfJoining: true, createdAt: true } }),
    tx.leaveBalance.findMany({ where: { employeeId, leaveTypeId: type.id, year: { lte: year } }, orderBy: { year: "asc" } }),
  ]);
  const doj = employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1));
  const synced = rows.map((row) => ({ ...row, entitled: syncedEntitled(terms, row.year, doj, Number(row.entitled), asOf) }));
  const existing = synced.find((row) => row.year === year);
  if (existing) {
    const stored = rows.find((row) => row.year === year)!;
    if (existing.entitled !== Number(stored.entitled)) {
      return tx.leaveBalance.update({ where: { id: stored.id }, data: { entitled: existing.entitled } });
    }
    return stored;
  }
  const opening = resolveOpeningBalance(terms, year, doj, balanceRowsByYear(synced), firstAccrualYear(employee, year), asOf);
  return tx.leaveBalance.create({ data: { employeeId, leaveTypeId: type.id, year, entitled: opening.entitled, carriedForward: opening.carriedForward } });
}

export interface OverdrawnYear { year: number; available: number }

/**
 * Re-derive `carriedForward` of the years after `year` from their prior
 * year's row, after `year`'s balance changed (only for carry-forward types).
 * Walks forward while consecutive rows exist; a missing year stops the walk,
 * so imported or manually opened balances beyond a gap are left alone.
 * Returns the later years whose available balance is now negative (days
 * already carried forward and taken), so callers that reduce a balance can
 * refuse the change.
 */
export async function recomputeCarryForward(tx: Tx, employeeId: string, leaveTypeId: string, year: number, asOf: Date = new Date()): Promise<OverdrawnYear[]> {
  const type = await tx.leaveType.findUnique({ where: { id: leaveTypeId } });
  if (!type || !type.isCarryForward) return [];
  const rows = await tx.leaveBalance.findMany({ where: { employeeId, leaveTypeId, year: { gte: year } }, orderBy: { year: "asc" } });
  if (!rows.length || rows[0].year !== year) return [];
  const terms = leaveTypeTerms(type);
  const employee = await tx.employee.findUnique({ where: { id: employeeId }, select: { dateOfJoining: true } });
  const doj = employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1));
  const overdrawn: OverdrawnYear[] = [];
  let prior: PriorBalanceLike = {
    entitled: syncedEntitled(terms, rows[0].year, doj, Number(rows[0].entitled), asOf),
    carriedForward: Number(rows[0].carriedForward), used: Number(rows[0].used), pending: Number(rows[0].pending),
  };
  for (let i = 1; i < rows.length && rows[i].year === rows[i - 1].year + 1; i++) {
    const row = rows[i];
    const carriedForward = round2(openingCarriedForward(terms, prior));
    if (carriedForward !== Number(row.carriedForward)) {
      await tx.leaveBalance.update({ where: { id: row.id }, data: { carriedForward } });
    }
    const current = { entitled: syncedEntitled(terms, row.year, doj, Number(row.entitled), asOf), carriedForward, used: Number(row.used), pending: Number(row.pending) };
    const available = availableOf(current);
    if (available < 0) overdrawn.push({ year: row.year, available });
    prior = current;
  }
  return overdrawn;
}

// ---------- Comp-off credits ----------

type CreditRow = { id: string; earnedOn: Date; days: unknown; usedDays: unknown; expiredDays: unknown };

/** Lock the employee's credits for a leave type, oldest first. */
async function lockCredits(tx: Tx, employeeId: string, leaveTypeId: string): Promise<CreditRow[]> {
  return tx.$queryRaw<CreditRow[]>`
    SELECT id, "earnedOn", days, "usedDays", "expiredDays" FROM "CompOffCredit"
    WHERE "employeeId" = ${employeeId} AND "leaveTypeId" = ${leaveTypeId}
    ORDER BY "earnedOn" ASC, "createdAt" ASC, id ASC
    FOR UPDATE`;
}

const remainingOf = (credit: CreditRow) => round2(Number(credit.days) - Number(credit.usedDays) - Number(credit.expiredDays));

/**
 * Which credits a comp-off leave in `year` may draw on: credits earned in the
 * leave's year, plus earlier years' when the type carries forward.
 */
function usableIn(credit: CreditRow, year: number, carryForward: boolean) {
  const earned = credit.earnedOn.getUTCFullYear();
  return earned === year || (carryForward && earned < year);
}

/**
 * Approved comp-off leave consumes the oldest credits first (FIFO). Days not
 * covered by credits come from comp-off days credited before credits were
 * tracked. Returns the days taken from credits.
 */
export async function consumeCompOffCredits(tx: Tx, employeeId: string, leaveTypeId: string, days: number, year: number, carryForward: boolean): Promise<number> {
  let left = round2(days);
  for (const credit of await lockCredits(tx, employeeId, leaveTypeId)) {
    if (left <= 0) break;
    if (!usableIn(credit, year, carryForward)) continue;
    const take = Math.min(left, remainingOf(credit));
    if (take <= 0) continue;
    await tx.compOffCredit.update({ where: { id: credit.id }, data: { usedDays: { increment: take } } });
    left = round2(left - take);
  }
  return round2(days - left);
}

/** Reversed comp-off leave gives days back to the newest consumed credits first. */
export async function releaseCompOffCredits(tx: Tx, employeeId: string, leaveTypeId: string, days: number, year: number, carryForward: boolean): Promise<number> {
  let left = round2(days);
  for (const credit of (await lockCredits(tx, employeeId, leaveTypeId)).reverse()) {
    if (left <= 0) break;
    if (!usableIn(credit, year, carryForward)) continue;
    const give = Math.min(left, Number(credit.usedDays));
    if (give <= 0) continue;
    await tx.compOffCredit.update({ where: { id: credit.id }, data: { usedDays: { decrement: give } } });
    left = round2(left - give);
  }
  return round2(days - left);
}

/**
 * Days of each expired credit that lapse: its unused days, less what pending
 * comp-off applications have reserved. Pending days are allocated to the
 * oldest credits first, as approval would consume them. Pure.
 */
export function lapsingDays(credits: { id: string; remaining: number; expired: boolean }[], pendingDays: number): Map<string, number> {
  let reserved = Math.max(0, pendingDays);
  const out = new Map<string, number>();
  for (const credit of credits) {
    const held = Math.min(reserved, Math.max(0, credit.remaining));
    reserved = round2(reserved - held);
    const lapse = round2(credit.remaining - held);
    if (credit.expired && lapse > 0) out.set(credit.id, lapse);
  }
  return out;
}

/**
 * Lapse the employee's comp-off credits that expired before `today` (one
 * leave type). Sets `expiredDays`, takes the days out of the earning year's
 * balance and refreshes the carry-forward. Idempotent: a second run finds
 * nothing left to lapse. Returns the days and number of credits lapsed.
 */
export async function expireCompOffCredits(tx: Tx, employeeId: string, leaveTypeId: string, today: Date): Promise<{ days: number; credits: number }> {
  const credits = await lockCredits(tx, employeeId, leaveTypeId);
  if (!credits.length) return { days: 0, credits: 0 };
  const expiries = await tx.compOffCredit.findMany({ where: { id: { in: credits.map((c) => c.id) } }, select: { id: true, expiresOn: true } });
  const expiresOn = new Map(expiries.map((c) => [c.id, c.expiresOn]));
  const firstYear = credits[0].earnedOn.getUTCFullYear();
  const pending = await tx.leaveBalance.aggregate({ where: { employeeId, leaveTypeId, year: { gte: firstYear } }, _sum: { pending: true } });
  const lapse = lapsingDays(
    credits.map((c) => {
      const end = expiresOn.get(c.id);
      return { id: c.id, remaining: remainingOf(c), expired: !!end && end.getTime() < today.getTime() };
    }),
    Number(pending._sum.pending ?? 0),
  );
  if (!lapse.size) return { days: 0, credits: 0 };
  const byYear = new Map<number, number>();
  for (const credit of credits) {
    const days = lapse.get(credit.id);
    if (!days) continue;
    await tx.compOffCredit.update({ where: { id: credit.id }, data: { expiredDays: { increment: days } } });
    const year = credit.earnedOn.getUTCFullYear();
    byYear.set(year, round2((byYear.get(year) ?? 0) + days));
  }
  let total = 0;
  for (const [year, days] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
    total = round2(total + days);
    const row = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });
    if (row) {
      await tx.leaveBalance.update({ where: { id: row.id }, data: { entitled: round2(Math.max(0, Number(row.entitled) - days)) } });
      await recomputeCarryForward(tx, employeeId, leaveTypeId, year);
    }
  }
  return { days: total, credits: lapse.size };
}
