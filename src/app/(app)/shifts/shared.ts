/** Client-side types and helpers shared by the /shifts tabs. */

export interface ShiftOption { id: string; name: string; code: string; startTime: string; endTime: string; color?: string; locationId?: string | null }
export interface Option { id: string; name: string }
export interface PersonOption { id: string; firstName: string; lastName: string; employeeCode: string }

export interface DayCell {
  date: string;
  shift: { id: string; code: string; name: string; color: string } | null;
  source: "SITE" | "ROSTER" | "ROTATION" | "DEFAULT" | "FALLBACK" | "NONE";
  weekOff: boolean;
  holiday: { name: string; isPaid: boolean; scope: "COMPANY" | "PLANT" } | null;
  leave: { code: string; name: string; halfDay: boolean } | null;
  status: "HOLIDAY" | "WEEK_OFF" | "LEAVE" | "SHIFT" | "UNSCHEDULED";
}

export function isoDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD plus n calendar days (timezone-safe). */
export function shiftIso(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayShort(date: string) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", timeZone: "UTC" });
}

export function dayLabel(date: string) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}

export const SOURCE_LABEL: Record<DayCell["source"], string> = {
  SITE: "client-site duty",
  ROSTER: "roster",
  ROTATION: "rotation",
  DEFAULT: "default shift",
  FALLBACK: "company first shift",
  NONE: "no shift",
};

export const errorText = (e: unknown) => (e instanceof Error ? e.message : "Failed");
