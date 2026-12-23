import type { Prisma } from "@prisma/client";
import { isPayrollWorkingDay } from "../rules";
import { chooseDayShift, coversDate, parsePattern, rotationShiftIdOn, type PatternStep } from "../shift-rotation";

/**
 * Payroll's working-day calendar: the same day resolution as attendance and
 * the roster grid (src/lib/shift-rotation.ts) — site assignment → roster →
 * rotation → default shift — plus company holidays and the holidays of the
 * employee's own plant, loaded in a fixed number of queries for the whole
 * run.
 *
 * Without rotations or plant holidays this is exactly the previous payroll
 * calendar: the company weekly off with the day's shift working days
 * (recorded shift first, 6 when none) and paid company holidays excluded.
 * Unlike the roster grid there is no "first company shift" fallback, which
 * payroll never used.
 */

type Tx = Prisma.TransactionClient;
const iso = (d: Date) => d.toISOString().slice(0, 10);

interface Rotation { startDate: Date; endDate: Date | null; offsetDays: number; pattern: PatternStep[] }

export interface PayrollCalendarData {
  rotations: Map<string, Rotation[]>;
  shiftWorkingDays: Map<string, number>;
  /** date → isPaid (company-wide). */
  companyHolidays: Map<string, boolean>;
  /** `${locationId}|${date}` → isPaid. */
  plantHolidays: Map<string, boolean>;
}

export async function loadPayrollCalendar(tx: Tx, companyId: string, employeeIds: string[], from: Date, to: Date): Promise<PayrollCalendarData> {
  const overlapping = { startDate: { lte: to }, OR: [{ endDate: null }, { endDate: { gte: from } }] };
  const [holidays, plantHolidays, rotations, shifts] = await Promise.all([
    tx.holiday.findMany({ where: { companyId, date: { gte: from, lte: to } }, select: { date: true, isPaid: true } }),
    tx.plantHoliday.findMany({ where: { companyId, date: { gte: from, lte: to } }, select: { locationId: true, date: true, isPaid: true } }),
    employeeIds.length
      ? tx.rotationAssignment.findMany({
          where: { employee: { companyId }, rotation: { companyId }, ...overlapping },
          select: { employeeId: true, startDate: true, endDate: true, offsetDays: true, rotation: { select: { patternJson: true } } },
          orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
        })
      : Promise.resolve([]),
    tx.shiftType.findMany({ where: { companyId }, select: { id: true, workingDays: true } }),
  ]);
  const byEmployee = new Map<string, Rotation[]>();
  for (const row of rotations) {
    const list = byEmployee.get(row.employeeId) ?? [];
    list.push({ startDate: row.startDate, endDate: row.endDate, offsetDays: row.offsetDays, pattern: parsePattern(row.rotation.patternJson) });
    byEmployee.set(row.employeeId, list);
  }
  return {
    rotations: byEmployee,
    shiftWorkingDays: new Map(shifts.map((s) => [s.id, s.workingDays])),
    companyHolidays: new Map(holidays.map((h) => [iso(h.date), h.isPaid])),
    plantHolidays: new Map(plantHolidays.map((h) => [`${h.locationId}|${iso(h.date)}`, h.isPaid])),
  };
}

type WithDays = { workingDays: number } | null | undefined;

export interface CalendarEmployee {
  id: string;
  locationId: string | null;
  defaultShift: WithDays;
  siteAssignments: { date: Date; shift: WithDays }[];
  /** Roster rows, latest start first (as payroll loads them). */
  shiftAssignments: { startDate: Date; endDate: Date | null; shiftType: WithDays }[];
}

export interface PayrollDay {
  /** Counts in the payroll working-day denominator. */
  working: boolean;
  weekOff: boolean;
  /** Holiday on the date (company first, else the employee's plant), or null. */
  holiday: { isPaid: boolean; scope: "COMPANY" | "PLANT" } | null;
  /** The day's week-off was decided by a rotation. */
  rotation: boolean;
}

/** One employee-day; `recordedShift` is the shift on an existing attendance row. */
export function payrollDay(data: PayrollCalendarData, employee: CalendarEmployee, day: Date, weekOffDay: number, recordedShift?: WithDays): PayrollDay {
  const key = iso(day);
  const companyPaid = data.companyHolidays.get(key);
  const plantPaid = employee.locationId ? data.plantHolidays.get(`${employee.locationId}|${key}`) : undefined;
  const holiday = companyPaid !== undefined ? { isPaid: companyPaid, scope: "COMPANY" as const }
    : plantPaid !== undefined ? { isPaid: plantPaid, scope: "PLANT" as const } : null;

  const site = employee.siteAssignments.find((a) => a.date.getTime() === day.getTime())?.shift ?? null;
  const row = employee.shiftAssignments.find((a) => a.startDate <= day && (!a.endDate || a.endDate >= day));
  const cover = data.rotations.get(employee.id)?.find((r) => coversDate(r, day));
  const rotationShiftId = cover ? rotationShiftIdOn(cover.pattern, cover, day) : undefined;
  const rotationDays = rotationShiftId ? data.shiftWorkingDays.get(rotationShiftId) : undefined;
  const resolved = chooseDayShift<{ workingDays: number }>({
    site,
    roster: row?.shiftType ? { startDate: row.startDate, endDate: row.endDate, shift: row.shiftType } : null,
    rotation: cover && rotationShiftId !== undefined
      ? { startDate: cover.startDate, shiftTypeId: rotationShiftId, shift: rotationDays === undefined ? null : { workingDays: rotationDays } }
      : null,
    defaultShift: employee.defaultShift ?? null,
    fallback: null,
  });
  const weekOff = resolved.weekOff !== null
    ? resolved.weekOff
    : !isPayrollWorkingDay(day, weekOffDay, (recordedShift ?? resolved.shift)?.workingDays ?? 6, false);
  return { working: !weekOff && !holiday?.isPaid, weekOff, holiday, rotation: resolved.weekOff !== null };
}
