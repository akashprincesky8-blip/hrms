import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { isPayrollWorkingDay } from "./rules";
import { addCalendarDays } from "./utils";

/**
 * Shift rotations and the per-employee day calendar.
 *
 * A rotation is a repeating pattern of steps, e.g. 6 days A, 1 off, 6 days B,
 * 1 off. A step whose shiftTypeId is null is a week-off. An employee follows a
 * rotation from an assignment's startDate, entering the cycle at offsetDays.
 *
 * Day resolution (shared by attendance and the roster grid):
 *   site assignment → roster ShiftAssignment → rotation → default shift → first shift.
 * A roster row overrides the rotation when it is an explicit range (has an
 * endDate) or starts on/after the rotation assignment; an older open-ended
 * roster row is the employee's standing shift, which the rotation replaces.
 * While a rotation covers a date it decides the week-off (a roster or site
 * override on such a date is a working day); without one the company weekly
 * off applies exactly as before.
 */

export interface PatternStep { shiftTypeId: string | null; days: number }

export const MAX_CYCLE_DAYS = 366;
const DAY_MS = 86_400_000;

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

/** Stored pattern JSON → steps (malformed steps are dropped; stored patterns are validated on write). */
export function parsePattern(value: unknown): PatternStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const step = raw as Record<string, unknown>;
    const days = Number(step.days);
    if (!Number.isInteger(days) || days < 1) return [];
    return [{ shiftTypeId: typeof step.shiftTypeId === "string" && step.shiftTypeId ? step.shiftTypeId : null, days }];
  });
}

export function cycleDaysOf(pattern: PatternStep[]): number {
  return pattern.reduce((sum, step) => sum + step.days, 0);
}

/** Shape problems of a pattern (shift ownership is checked by the API), or null. */
export function patternShapeError(pattern: PatternStep[]): string | null {
  if (!pattern.length) return "Add at least one step to the pattern";
  if (pattern.some((step) => !Number.isInteger(step.days) || step.days < 1)) return "Each step needs at least one day";
  if (!pattern.some((step) => step.shiftTypeId)) return "The pattern needs at least one working day";
  if (cycleDaysOf(pattern) > MAX_CYCLE_DAYS) return `A cycle can be at most ${MAX_CYCLE_DAYS} days`;
  return null;
}

const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: Date, to: Date): number {
  return Math.round((utcDay(to) - utcDay(from)) / DAY_MS);
}

/** 0-based day of the cycle on `date`, or null before the start. */
export function cycleIndex(startDate: Date, offsetDays: number, date: Date, cycleDays: number): number | null {
  if (cycleDays < 1) return null;
  const elapsed = daysBetween(startDate, date);
  if (elapsed < 0) return null;
  return (((elapsed + offsetDays) % cycleDays) + cycleDays) % cycleDays;
}

export function patternStepAt(pattern: PatternStep[], index: number): PatternStep | null {
  let left = index;
  for (const step of pattern) {
    if (left < step.days) return step;
    left -= step.days;
  }
  return null;
}

export interface RotationCover { startDate: Date; endDate: Date | null; offsetDays: number }

export function coversDate(assignment: { startDate: Date; endDate: Date | null }, date: Date): boolean {
  return utcDay(assignment.startDate) <= utcDay(date) && (!assignment.endDate || utcDay(assignment.endDate) >= utcDay(date));
}

/**
 * The rotation's shift on a date: a shift type id, null for a week-off, or
 * undefined when the assignment does not cover the date.
 */
export function rotationShiftIdOn(pattern: PatternStep[], assignment: RotationCover, date: Date): string | null | undefined {
  if (!coversDate(assignment, date)) return undefined;
  const index = cycleIndex(assignment.startDate, assignment.offsetDays, date, cycleDaysOf(pattern));
  if (index == null) return undefined;
  const step = patternStepAt(pattern, index);
  return step ? step.shiftTypeId : undefined;
}

/** Two date ranges (null end = open-ended) share at least one day. */
export function rangesOverlap(a: { startDate: Date; endDate: Date | null }, b: { startDate: Date; endDate: Date | null }): boolean {
  return (!a.endDate || utcDay(a.endDate) >= utcDay(b.startDate)) && (!b.endDate || utcDay(b.endDate) >= utcDay(a.startDate));
}

export type DaySource = "SITE" | "ROSTER" | "ROTATION" | "DEFAULT" | "FALLBACK" | "NONE";

export interface DayShiftInput<S> {
  site?: S | null;
  /** The roster row in effect on the date (latest start wins). */
  roster?: { startDate: Date; endDate: Date | null; shift: S } | null;
  /** shiftTypeId null = rotation week-off; a non-null id whose shift is missing is ignored. */
  rotation?: { startDate: Date; shiftTypeId: string | null; shift: S | null } | null;
  defaultShift?: S | null;
  fallback?: S | null;
}

export interface DayShift<S> {
  shift: S | null;
  source: DaySource;
  /** Decided by a rotation (true/false), or null: apply the company weekly off. */
  weekOff: boolean | null;
}

/** Pure resolution order for one employee-day (see the file comment). */
export function chooseDayShift<S>(input: DayShiftInput<S>): DayShift<S> {
  const rotation = input.rotation && (input.rotation.shiftTypeId === null || input.rotation.shift) ? input.rotation : null;
  const covered = rotation ? false : null;
  if (input.site) return { shift: input.site, source: "SITE", weekOff: covered };
  const roster = input.roster;
  if (roster && (!rotation || roster.endDate || utcDay(roster.startDate) >= utcDay(rotation.startDate))) {
    return { shift: roster.shift, source: "ROSTER", weekOff: covered };
  }
  if (rotation) {
    // A rotation week-off keeps a shift for timing (OT on a rest day) but is off.
    if (rotation.shiftTypeId === null) return { shift: input.defaultShift ?? input.fallback ?? null, source: "ROTATION", weekOff: true };
    return { shift: rotation.shift, source: "ROTATION", weekOff: false };
  }
  if (input.defaultShift) return { shift: input.defaultShift, source: "DEFAULT", weekOff: null };
  if (input.fallback) return { shift: input.fallback, source: "FALLBACK", weekOff: null };
  return { shift: null, source: "NONE", weekOff: null };
}

/** Week-off for a resolved day: the rotation's answer, else the company weekly off. */
export function dayIsWeekOff(day: DayShift<{ workingDays?: number | null }>, date: Date, weekOffDay: number, workingDays?: number | null): boolean {
  if (day.weekOff !== null) return day.weekOff;
  return !isPayrollWorkingDay(date, weekOffDay, workingDays ?? day.shift?.workingDays ?? 6, false);
}

// ---------- Batch calendar (roster grid, previews, swap checks) ----------

export interface CalendarEmployee { id: string; locationId: string | null; defaultShiftId: string | null }

export interface CalendarShift { id: string; code: string; name: string; color: string; startTime: string; endTime: string; isNightShift: boolean; workingDays: number; locationId: string | null }

export interface CalendarDay {
  date: string;
  shift: CalendarShift | null;
  source: DaySource;
  weekOff: boolean;
  holiday: { name: string; isPaid: boolean; scope: "COMPANY" | "PLANT" } | null;
  leave: { code: string; name: string; halfDay: boolean } | null;
  /** What the day is, in display priority. */
  status: "HOLIDAY" | "WEEK_OFF" | "LEAVE" | "SHIFT" | "UNSCHEDULED";
  rotationId: string | null;
}

const shiftSelect = { id: true, code: true, name: true, color: true, startTime: true, endTime: true, isNightShift: true, workingDays: true, locationId: true } as const;
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Resolved days for several employees over [from, to] (inclusive, at most a
 * few months), in a fixed number of queries. Same rules as resolveDay in
 * attendance.ts.
 */
export async function buildCalendar(
  companyId: string,
  employees: CalendarEmployee[],
  from: Date,
  to: Date,
  weekOffDay: number,
  client: Client = db,
): Promise<Map<string, CalendarDay[]>> {
  const ids = employees.map((e) => e.id);
  const result = new Map<string, CalendarDay[]>();
  if (!ids.length || to < from) return result;
  const locations = [...new Set(employees.map((e) => e.locationId).filter((id): id is string => !!id))];
  const overlapping = { startDate: { lte: to }, OR: [{ endDate: null }, { endDate: { gte: from } }] };
  const [shiftTypes, sites, roster, rotations, holidays, plantHolidays, leaves] = await Promise.all([
    client.shiftType.findMany({ where: { companyId }, select: shiftSelect, orderBy: { code: "asc" } }),
    client.siteAssignment.findMany({ where: { employeeId: { in: ids }, employee: { companyId }, date: { gte: from, lte: to } }, select: { employeeId: true, date: true, shiftId: true } }),
    client.shiftAssignment.findMany({ where: { employeeId: { in: ids }, employee: { companyId }, ...overlapping }, select: { employeeId: true, shiftTypeId: true, startDate: true, endDate: true, createdAt: true }, orderBy: [{ startDate: "desc" }, { createdAt: "desc" }] }),
    client.rotationAssignment.findMany({ where: { employeeId: { in: ids }, employee: { companyId }, rotation: { companyId }, ...overlapping }, select: { employeeId: true, startDate: true, endDate: true, offsetDays: true, rotation: { select: { id: true, patternJson: true } } } }),
    client.holiday.findMany({ where: { companyId, date: { gte: from, lte: to } }, select: { date: true, name: true, isPaid: true } }),
    locations.length ? client.plantHoliday.findMany({ where: { companyId, locationId: { in: locations }, date: { gte: from, lte: to } }, select: { locationId: true, date: true, name: true, isPaid: true } }) : Promise.resolve([]),
    client.leaveRequest.findMany({ where: { employeeId: { in: ids }, employee: { companyId }, status: "APPROVED", startDate: { lte: to }, endDate: { gte: from } }, select: { employeeId: true, startDate: true, endDate: true, isHalfDay: true, leaveType: { select: { code: true, name: true } } } }),
  ]);
  const byId = new Map(shiftTypes.map((s) => [s.id, s]));
  const fallback = shiftTypes[0] ?? null;
  const companyHoliday = new Map(holidays.map((h) => [iso(h.date), h]));
  const plantHoliday = new Map(plantHolidays.map((h) => [`${h.locationId}|${iso(h.date)}`, h]));
  const siteOn = new Map(sites.map((s) => [`${s.employeeId}|${iso(s.date)}`, s.shiftId]));

  for (const employee of employees) {
    const days: CalendarDay[] = [];
    const rows = roster.filter((r) => r.employeeId === employee.id);
    const covers = rotations.filter((r) => r.employeeId === employee.id).map((r) => ({ ...r, pattern: parsePattern(r.rotation.patternJson) }));
    const ownLeaves = leaves.filter((l) => l.employeeId === employee.id);
    const defaultShift = employee.defaultShiftId ? byId.get(employee.defaultShiftId) ?? null : null;
    for (let day = from; day <= to; day = addCalendarDays(day, 1)) {
      const key = iso(day);
      const siteShiftId = siteOn.get(`${employee.id}|${key}`);
      const row = rows.find((r) => coversDate(r, day));
      const cover = covers.find((r) => coversDate(r, day));
      const rotationShiftId = cover ? rotationShiftIdOn(cover.pattern, cover, day) : undefined;
      const resolved = chooseDayShift<CalendarShift>({
        site: siteShiftId ? byId.get(siteShiftId) ?? null : null,
        roster: row && byId.get(row.shiftTypeId) ? { startDate: row.startDate, endDate: row.endDate, shift: byId.get(row.shiftTypeId)! } : null,
        rotation: cover && rotationShiftId !== undefined ? { startDate: cover.startDate, shiftTypeId: rotationShiftId, shift: rotationShiftId ? byId.get(rotationShiftId) ?? null : null } : null,
        defaultShift,
        fallback,
      });
      const weekOff = dayIsWeekOff(resolved, day, weekOffDay);
      const plant = employee.locationId ? plantHoliday.get(`${employee.locationId}|${key}`) : undefined;
      const company = companyHoliday.get(key);
      const holiday = company ? { name: company.name, isPaid: company.isPaid, scope: "COMPANY" as const } : plant ? { name: plant.name, isPaid: plant.isPaid, scope: "PLANT" as const } : null;
      const leaveRow = ownLeaves.find((l) => l.startDate <= day && l.endDate >= day);
      const leave = leaveRow ? { code: leaveRow.leaveType.code, name: leaveRow.leaveType.name, halfDay: leaveRow.isHalfDay } : null;
      const status: CalendarDay["status"] = holiday ? "HOLIDAY" : weekOff ? "WEEK_OFF" : leave ? "LEAVE" : resolved.shift ? "SHIFT" : "UNSCHEDULED";
      days.push({ date: key, shift: resolved.shift, source: resolved.source, weekOff, holiday, leave, status, rotationId: resolved.source === "ROTATION" && cover ? cover.rotation.id : null });
    }
    result.set(employee.id, days);
  }
  return result;
}

/** Pattern-only preview: what a rotation gives from startDate at an offset, for `days` days. */
export function previewPattern(pattern: PatternStep[], startDate: Date, offsetDays: number, days: number): { date: string; shiftTypeId: string | null }[] {
  const out: { date: string; shiftTypeId: string | null }[] = [];
  for (let i = 0; i < days; i++) {
    const date = addCalendarDays(startDate, i);
    const shiftTypeId = rotationShiftIdOn(pattern, { startDate, endDate: null, offsetDays }, date);
    out.push({ date: iso(date), shiftTypeId: shiftTypeId ?? null });
  }
  return out;
}
