export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export const DATE_ONLY_RE = /^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** True when `timeZone` is a valid IANA name Intl accepts. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format();
    return true;
  } catch {
    return false;
  }
}

/** Fall back to UTC instead of throwing RangeError on a corrupt stored tz. */
export function sanitizeTimeZone(timeZone: string | undefined | null): string {
  return timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC";
}

function zonedPartMap(d: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: sanitizeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

/** Calendar date at a company's timezone, formatted as YYYY-MM-DD. */
export function todayISO(d: Date = new Date(), timeZone?: string): string {
  if (!timeZone) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  const p = zonedPartMap(d, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Parse a calendar date strictly. Calendar-only database values are stored at UTC midnight. */
export function parseDateOnly(value: string): Date | null {
  if (!DATE_ONLY_RE.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

export function dateOnlyInTimeZone(d: Date = new Date(), timeZone = "UTC"): Date {
  return parseDateOnly(todayISO(d, timeZone))!;
}

/** Convert a wall-clock date/time in an IANA timezone to its UTC instant. */
export function zonedDateTimeToUtc(date: string, time: string, timeZone: string): Date | null {
  const calendarDate = parseDateOnly(date);
  if (!calendarDate || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hour, minute] = time.split(":").map(Number);
  const target = Date.UTC(calendarDate.getUTCFullYear(), calendarDate.getUTCMonth(), calendarDate.getUTCDate(), hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = zonedPartMap(new Date(guess), timeZone);
    const represented = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
    guess += target - represented;
  }
  return new Date(guess);
}

export function monthStart(month: string): Date {
  if (!MONTH_RE.test(month)) throw new RangeError("Month must be in YYYY-MM format");
  return new Date(`${month}-01T00:00:00.000Z`);
}

export function monthEnd(month: string): Date {
  if (!MONTH_RE.test(month)) throw new RangeError("Month must be in YYYY-MM format");
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
}

export function currentMonth(d: Date = new Date(), timeZone?: string): string {
  return todayISO(d, timeZone).slice(0, 7);
}

export function minutesInTimeZone(d: Date, timeZone?: string): number {
  if (!timeZone) return d.getHours() * 60 + d.getMinutes();
  const p = zonedPartMap(d, timeZone);
  return Number(p.hour) * 60 + Number(p.minute);
}

/** Weekday for either a UTC-midnight calendar date or an instant in a timezone (0 = Sunday). */
export function weekdayInTimeZone(d: Date, timeZone?: string): number {
  if (!timeZone) return d.getUTCDay();
  const dateOnly = dateOnlyInTimeZone(d, timeZone);
  return dateOnly.getUTCDay();
}

/** Return the Monday containing a UTC-midnight calendar date. */
export function weekStart(date: Date): Date {
  const result = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const offset = (result.getUTCDay() + 6) % 7;
  result.setUTCDate(result.getUTCDate() - offset);
  return result;
}

export function addCalendarDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

// A fixed locale keeps server-rendered and browser-rendered text identical
// (the runtime default differs between Node and each browser, which caused
// React hydration mismatches) and gives Indian-style dates: 12 Dec 2026.
const DISPLAY_LOCALE = "en-IN";

/** Clock time of an instant, e.g. "09:05 AM"; pass the company timezone when known. */
export function fmtTime(d?: string | Date | null, timeZone?: string): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString(DISPLAY_LOCALE, { hour: "2-digit", minute: "2-digit", hour12: true, ...(timeZone ? { timeZone } : {}) }).toUpperCase();
}

/** Calendar date (stored at UTC midnight), e.g. "12 Dec 2026". */
export function fmtDate(d?: string | Date | null): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(DISPLAY_LOCALE, { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

/**
 * Calendar date of a moment in time (createdAt, syncedAt...). fmtDate pins
 * UTC because date-only values are stored as UTC midnight; for real
 * timestamps that would show the previous day between 00:00 and 05:30 IST.
 */
export function fmtInstantDate(d?: string | Date | null, timeZone?: string): string {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(DISPLAY_LOCALE, { day: "2-digit", month: "short", year: "numeric", ...(timeZone ? { timeZone } : {}) });
}

export function fmtMinutes(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function fmtMoney(n: number | string, currency = "INR"): string {
  const num = (typeof n === "string" ? parseFloat(n) : n) || 0;
  // Whole rupees stay "₹96,557"; any paise show both digits ("₹96,557.80").
  const fraction = Number.isInteger(Math.round(num * 100) / 100) ? 0 : 2;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    minimumFractionDigits: fraction, maximumFractionDigits: 2,
  }).format(num);
}

export function minutesBetween(a: Date, b: Date): number {
  return Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
}
