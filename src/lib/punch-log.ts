/**
 * Raw punch log (PunchLog) and the machine-ingest pipeline.
 *
 * Every punch, from the phone, the PIN terminal, the face kiosk or an
 * attendance machine, is stored once as an append-only PunchLog row. The
 * attendance day (AttendanceRecord) is derived from those rows:
 *
 *   - app punches (mobile, PIN terminal, face kiosk) already write the
 *     attendance record themselves, so their log row is PROCESSED at once;
 *   - machine punches (POST /api/devices/punches, CSV import) are stored
 *     PENDING, classified (UNMATCHED / DUPLICATE) and then applied to the
 *     attendance day here. A write the database refuses (payroll period,
 *     attendance lock) marks the row ERROR with a readable message instead of
 *     failing the whole batch.
 *
 * See docs/DEVICES.md for the device contract.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AttendanceSource, DeviceDirection, Prisma, PunchDirection, PunchLogStatus, ShiftType } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { logError } from "./logger";
import { plantIdsFor } from "./plant-scope";
import {
  computePunchPair,
  getCompanySettings,
  holidayOn,
  isDateInLockedPayroll,
  PAYROLL_LOCKED_MESSAGE,
  resolveDay,
  type ResolvedSettings,
} from "./attendance";
import {
  computeLateArrival,
  graceMinutesForShift,
  inOvernightTail,
  minutesSinceMidnight,
  parseHHMM,
  shiftWindow,
} from "./rules";
import { dayIsWeekOff, type DayShift } from "./shift-rotation";
import { suspensionDays, type SuspensionDay } from "./discipline-pay";
import { MAX_OPEN_CHECK_IN_MS, NIGHT_CHECKOUT_GRACE_MINUTES } from "./punch-window";
import { addCalendarDays, dateOnlyInTimeZone, monthStart, zonedDateTimeToUtc } from "./utils";

/** Most punches one ingest call may carry. */
export const MAX_PUNCHES_PER_BATCH = 1000;
/** Largest CSV accepted by the import (characters). */
export const MAX_CSV_LENGTH = 2_000_000;
/** A machine clock may run slightly fast; later than this is refused. */
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
/** Same as punch.ts: an IN older than this is never closed by an OUT. */
const MAX_OPEN_MS = MAX_OPEN_CHECK_IN_MS;
/** Same as the app checkout (punch-window.ts). */
const NIGHT_GRACE_MINUTES = NIGHT_CHECKOUT_GRACE_MINUTES;

export const NO_CHECK_IN_MESSAGE = "OUT punch with no check-in on this day or the previous night";
export const ON_LEAVE_MESSAGE = "Approved leave exists for this day";
export const INACTIVE_MESSAGE = "Employee is not active";
export const ATTENDANCE_LOCKED_MESSAGE = "Attendance for this month is locked. Ask for the period to be unlocked first.";
export const SUSPENDED_MESSAGE = "You are under suspension on this date";

// ---------- Day facts shared by every punch path ----------

/** The disciplinary suspension covering this calendar date, or null. */
export async function suspensionOn(client: Pick<Prisma.TransactionClient, "disciplinaryCase">, companyId: string, employeeId: string, date: Date): Promise<SuspensionDay | null> {
  return (await suspensionDays(client, companyId, employeeId, date, date))[0] ?? null;
}

/** Whether an approved half-day leave covers the date. */
export async function approvedHalfDayLeave(client: Pick<Prisma.TransactionClient, "leaveRequest">, companyId: string, employeeId: string, date: Date): Promise<boolean> {
  const leave = await client.leaveRequest.findFirst({
    where: { employeeId, employee: { companyId }, status: "APPROVED", isHalfDay: true, startDate: { lte: date }, endDate: { gte: date } },
    select: { id: true },
  });
  return !!leave;
}

/**
 * The approved hour-extension request of a day, if any. Its decision (paid
 * minutes and comp-off minutes) is final for that day's extra time: overtime
 * recomputed later from punches must not pay the comp-off minutes again.
 */
export async function approvedHourExtension(client: Pick<Prisma.TransactionClient, "hourExtensionRequest">, companyId: string, employeeId: string, date: Date) {
  return client.hourExtensionRequest.findFirst({
    where: { companyId, employeeId, date, status: "APPROVED" },
    select: { id: true, approvedMinutes: true, compOffMinutes: true, overtimeLogId: true },
  });
}

/**
 * Per-batch memo of day resolution (shift/rotation, holiday, suspension), so
 * a machine upload with many punches of one employee and day resolves that
 * day once instead of once per punch.
 */
export class DayCache {
  private days = new Map<string, Promise<DayShift<ShiftType>>>();
  private holidays = new Map<string, Promise<boolean>>();
  private suspensions = new Map<string, Promise<SuspensionDay | null>>();
  /** Lookups answered from the memo (for tests and logs). */
  hits = 0;

  private memo<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
    const found = map.get(key);
    if (found) {
      this.hits++;
      return found;
    }
    const value = load();
    value.catch(() => map.delete(key));
    map.set(key, value);
    return value;
  }

  day(companyId: string, employeeId: string, date: Date) {
    return this.memo(this.days, `${employeeId}|${date.toISOString()}`, () => resolveDay(companyId, employeeId, date));
  }

  holiday(companyId: string, employeeId: string, date: Date) {
    return this.memo(this.holidays, `${employeeId}|${date.toISOString()}`, async () => !!(await holidayOn(companyId, date, employeeId)));
  }

  suspension(companyId: string, employeeId: string, date: Date) {
    return this.memo(this.suspensions, `${employeeId}|${date.toISOString()}`, () => suspensionOn(db, companyId, employeeId, date));
  }
}

/**
 * A machine punch on a suspension day is kept in the raw log (never dropped)
 * but not applied to attendance; the log row is flagged with this reason.
 */
export class SuspendedPunchError extends ApiError {
  constructor(caseNo: string) {
    super(409, `${SUSPENDED_MESSAGE} (case ${caseNo}); punch kept in the log, not applied to attendance`);
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Employee codes are stored upper-case (see the employees API). */
export function normalizeEmployeeCode(code: string) {
  return code.trim().toUpperCase();
}

/** Dedupe key of a machine punch: the same device, code and instant is one punch. */
export function machineDedupeKey(deviceId: string, employeeCode: string, punchedAt: Date) {
  return sha256(`${deviceId}|${normalizeEmployeeCode(employeeCode)}|${punchedAt.getTime()}`);
}

/** Dedupe key of an app punch (phone, terminal, kiosk). */
export function appDedupeKey(attendanceId: string, direction: "IN" | "OUT", punchedAt: Date) {
  return sha256(`app|${attendanceId}|${direction}|${punchedAt.getTime()}`);
}

/** A fixed-direction reader wins; a BOTH device uses what it sent, else UNKNOWN. */
export function resolvePunchDirection(device: DeviceDirection, sent?: "IN" | "OUT" | null): PunchDirection {
  if (device === "IN" || device === "OUT") return device;
  return sent ?? "UNKNOWN";
}

/**
 * The earlier log this punch repeats: the nearest one of the same employee
 * within `windowMinutes`. A window of 0 turns duplicate detection off.
 */
export function findDuplicateOf(previous: ReadonlyArray<{ id: string; punchedAt: Date }>, punchedAt: Date, windowMinutes: number): string | null {
  if (!(windowMinutes > 0)) return null;
  const limit = windowMinutes * 60_000;
  let best: { id: string; gap: number } | null = null;
  for (const p of previous) {
    const gap = Math.abs(punchedAt.getTime() - p.punchedAt.getTime());
    if (gap <= limit && (!best || gap < best.gap)) best = { id: p.id, gap };
  }
  return best?.id ?? null;
}

const OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parse a punch time. ISO 8601 with an offset is taken as is. Without an
 * offset (typical of machine exports) it is the company's local time:
 * `YYYY-MM-DD HH:mm[:ss]`, `YYYY-MM-DDTHH:mm[:ss]`, or day-first
 * `DD-MM-YYYY HH:mm[:ss]` / `DD/MM/YYYY HH:mm[:ss]`.
 */
export function parsePunchTimestamp(value: string, timeZone: string, requireOffset = false): Date | null {
  const text = value.trim();
  if (!text) return null;
  if (OFFSET_RE.test(text)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) return null;
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (requireOffset) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  const dayFirst = /^(\d{2})[-/](\d{2})[-/](\d{4})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  let y: string, mo: string, d: string, h: string, mi: string, s: string | undefined;
  if (iso) [, y, mo, d, h, mi, s] = iso;
  else if (dayFirst) [, d, mo, y, h, mi, s] = dayFirst;
  else return null;
  if (Number(s ?? 0) > 59) return null;
  const at = zonedDateTimeToUtc(`${y}-${mo}-${d}`, `${h}:${mi}`, timeZone);
  return at ? new Date(at.getTime() + Number(s ?? 0) * 1000) : null;
}

/** "IN"/"OUT" from a CSV or payload cell; "" = not given; undefined = invalid. */
export function parseDirectionCell(value: string | undefined | null): "IN" | "OUT" | null | undefined {
  const v = (value ?? "").trim().toUpperCase();
  if (!v) return null;
  if (v === "IN" || v === "I") return "IN";
  if (v === "OUT" || v === "O") return "OUT";
  return undefined;
}

/** Split one CSV line (RFC 4180 quotes, comma or semicolon). */
function splitCsvLine(line: string, separator: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === separator) { cells.push(cell); cell = ""; }
    else cell += ch;
  }
  cells.push(cell);
  return cells.map((c) => c.trim());
}

export interface CsvPunchRow { line: number; employeeCode: string; punchedAt: Date; direction: "IN" | "OUT" | null }

/**
 * Parse a machine export: employee code, date-time, optional direction. A
 * first line that names its columns (e.g. "code,datetime,direction") is
 * skipped. Bad lines are reported, not fatal.
 */
export function parsePunchCsv(text: string, timeZone: string): { rows: CsvPunchRow[]; errors: { line: number; error: string }[] } {
  const rows: CsvPunchRow[] = [];
  const errors: { line: number; error: string }[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const separator = (lines.find((l) => l.trim()) ?? "").includes(";") && !(lines.find((l) => l.trim()) ?? "").includes(",") ? ";" : ",";
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (!raw.trim()) return;
    const [code = "", when = "", dir] = splitCsvLine(raw, separator);
    if (rows.length === 0 && errors.length === 0 && /code|employee|emp|date|time/i.test(code + when) && !parsePunchTimestamp(when, timeZone)) return;
    if (!code) return void errors.push({ line, error: "Employee code is empty" });
    if (code.length > 40) return void errors.push({ line, error: "Employee code is too long" });
    const punchedAt = parsePunchTimestamp(when, timeZone);
    if (!punchedAt) return void errors.push({ line, error: `Date-time "${when}" is not recognised (use YYYY-MM-DD HH:mm[:ss] or DD-MM-YYYY HH:mm)` });
    const direction = parseDirectionCell(dir);
    if (direction === undefined) return void errors.push({ line, error: `Direction "${dir}" must be IN or OUT (or empty)` });
    rows.push({ line, employeeCode: normalizeEmployeeCode(code), punchedAt, direction });
  });
  return { rows, errors };
}

/**
 * Readable reason for a write the database refused: the payroll period guard
 * (HRMS_PAYROLL_PERIOD_LOCKED), an attendance lock trigger, or an ApiError.
 * Returns null for errors that are not a refusal (callers log those).
 */
export function describeWriteRefusal(error: unknown): string | null {
  if (error instanceof ApiError) return error.message;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.includes("HRMS_PAYROLL_PERIOD_LOCKED")) return PAYROLL_LOCKED_MESSAGE;
  if (/HRMS_ATTENDANCE[A-Z_]*LOCK|attendance[^\n]{0,40}lock/i.test(message)) return ATTENDANCE_LOCKED_MESSAGE;
  return null;
}

// ---------- App punches (phone, PIN terminal, face kiosk) ----------

/**
 * Store the raw log of a punch the app already applied. Called inside the
 * punch transaction so the attendance write and its log commit together.
 */
export async function recordAppPunch(
  tx: Pick<Prisma.TransactionClient, "punchLog">,
  input: {
    companyId: string;
    employeeId: string;
    attendanceId: string;
    punchedAt: Date;
    direction: "IN" | "OUT";
    source: AttendanceSource;
    deviceId?: string | null;
  },
) {
  return tx.punchLog.create({
    data: {
      companyId: input.companyId,
      employeeId: input.employeeId,
      deviceId: input.deviceId ?? null,
      punchedAt: input.punchedAt,
      direction: input.direction,
      source: input.source,
      dedupeKey: appDedupeKey(input.attendanceId, input.direction, input.punchedAt),
      status: "PROCESSED",
      attendanceId: input.attendanceId,
      processedAt: input.punchedAt,
    },
  });
}

// ---------- Machine ingest ----------

export interface IncomingPunch { employeeCode: string; punchedAt: Date; direction?: "IN" | "OUT" | null }

export interface PunchResult {
  index: number;
  employeeCode: string;
  punchedAt: string;
  id: string | null;
  status: PunchLogStatus;
  /** True when this exact punch was already stored by an earlier upload. */
  resent: boolean;
  direction: PunchDirection;
  duplicateOfId?: string | null;
  attendanceId?: string | null;
  error?: string | null;
}

interface MachineDevice { id: string; companyId: string; direction: DeviceDirection }

/**
 * Store a batch of machine punches, then apply the new PENDING ones to
 * attendance. Re-sent punches (same dedupe key) are reported, not stored
 * again. Returns one result per input row, in input order.
 */
export async function ingestMachinePunches(input: {
  device: MachineDevice;
  punches: IncomingPunch[];
  source?: AttendanceSource;
  importBatch?: string | null;
  now?: Date;
  /** False for an HR upload: a file import is not a sign of life from the machine. */
  markAlive?: boolean;
}): Promise<PunchResult[]> {
  const { device } = input;
  const companyId = device.companyId;
  const source = input.source ?? "BIOMETRIC";
  const now = input.now ?? new Date();
  const settingsRow = await db.companySettings.findUnique({ where: { companyId }, select: { duplicatePunchMinutes: true } });
  const windowMinutes = settingsRow?.duplicatePunchMinutes ?? 2;

  const rows = input.punches.map((p, index) => {
    const employeeCode = normalizeEmployeeCode(p.employeeCode);
    return {
      index, employeeCode, punchedAt: p.punchedAt,
      direction: resolvePunchDirection(device.direction, p.direction ?? null),
      dedupeKey: machineDedupeKey(device.id, employeeCode, p.punchedAt),
    };
  });

  const keys = [...new Set(rows.map((r) => r.dedupeKey))];
  const existing = keys.length
    ? await db.punchLog.findMany({ where: { companyId, dedupeKey: { in: keys } } })
    : [];
  const existingByKey = new Map(existing.map((l) => [l.dedupeKey, l]));

  const codes = [...new Set(rows.map((r) => r.employeeCode))];
  const employees = codes.length
    ? await db.employee.findMany({ where: { companyId, employeeCode: { in: codes } }, select: { id: true, employeeCode: true } })
    : [];
  const employeeByCode = new Map(employees.map((e) => [e.employeeCode, e.id]));

  // Earlier originals of each employee near this batch's punches.
  const fresh = rows.filter((r) => !existingByKey.has(r.dedupeKey));
  const window = windowMinutes * 60_000;
  const employeeIds = [...new Set(fresh.map((r) => employeeByCode.get(r.employeeCode)).filter((id): id is string => !!id))];
  const times = fresh.map((r) => r.punchedAt.getTime());
  const prior = employeeIds.length && windowMinutes > 0
    ? await db.punchLog.findMany({
      where: {
        companyId, employeeId: { in: employeeIds },
        status: { notIn: ["DUPLICATE", "UNMATCHED"] },
        punchedAt: { gte: new Date(Math.min(...times) - window), lte: new Date(Math.max(...times) + window) },
      },
      select: { id: true, employeeId: true, punchedAt: true },
    })
    : [];
  const originals = new Map<string, { id: string; punchedAt: Date }[]>();
  for (const p of prior) {
    const list = originals.get(p.employeeId!) ?? [];
    list.push({ id: p.id, punchedAt: p.punchedAt });
    originals.set(p.employeeId!, list);
  }

  type Planned = Prisma.PunchLogCreateManyInput & { id: string };
  const planned = new Map<string, Planned>();
  // Earlier punches first, so the first of a burst is the original.
  for (const row of [...fresh].sort((a, b) => a.punchedAt.getTime() - b.punchedAt.getTime())) {
    if (planned.has(row.dedupeKey)) continue;
    const employeeId = employeeByCode.get(row.employeeCode) ?? null;
    let status: PunchLogStatus = "PENDING";
    let duplicateOfId: string | null = null;
    if (!employeeId) status = "UNMATCHED";
    else {
      const list = originals.get(employeeId) ?? [];
      duplicateOfId = findDuplicateOf(list, row.punchedAt, windowMinutes);
      if (duplicateOfId) status = "DUPLICATE";
      else {
        list.push({ id: "", punchedAt: row.punchedAt });
        originals.set(employeeId, list);
      }
    }
    const id = randomUUID();
    if (status === "PENDING" && employeeId) {
      const list = originals.get(employeeId)!;
      list[list.length - 1].id = id;
    }
    planned.set(row.dedupeKey, {
      id, companyId, deviceId: device.id, employeeId, employeeCode: row.employeeCode, punchedAt: row.punchedAt,
      direction: row.direction, source, dedupeKey: row.dedupeKey, status, duplicateOfId,
      importBatch: input.importBatch ?? null, receivedAt: now,
      processedAt: status === "PENDING" ? null : now,
    });
  }
  if (planned.size) await db.punchLog.createMany({ data: [...planned.values()], skipDuplicates: true });
  const stored = planned.size
    ? await db.punchLog.findMany({ where: { companyId, dedupeKey: { in: [...planned.keys()] } } })
    : [];
  const storedByKey = new Map(stored.map((l) => [l.dedupeKey, l]));
  // Rows this call inserted (a concurrent upload may have won the key).
  const inserted = new Set(stored.filter((l) => planned.get(l.dedupeKey)?.id === l.id).map((l) => l.id));

  const pendingIds = stored.filter((l) => inserted.has(l.id) && l.status === "PENDING")
    .sort((a, b) => a.punchedAt.getTime() - b.punchedAt.getTime()).map((l) => l.id);
  const outcomes = await processPunchLogs(companyId, pendingIds);

  if (input.markAlive !== false) await markDeviceAlive(device.id, now);

  const seenInBatch = new Set<string>();
  return rows.map((row) => {
    const prev = existingByKey.get(row.dedupeKey);
    const log = prev ?? storedByKey.get(row.dedupeKey) ?? null;
    const resent = !!prev || !log || !inserted.has(log.id) || seenInBatch.has(row.dedupeKey);
    seenInBatch.add(row.dedupeKey);
    const outcome = log ? outcomes.get(log.id) : undefined;
    return {
      index: row.index,
      employeeCode: row.employeeCode,
      punchedAt: row.punchedAt.toISOString(),
      id: log?.id ?? null,
      status: outcome?.status ?? log?.status ?? "PENDING",
      resent,
      direction: log?.direction ?? row.direction,
      duplicateOfId: log?.duplicateOfId ?? null,
      attendanceId: outcome?.attendanceId ?? log?.attendanceId ?? null,
      error: outcome?.error ?? log?.error ?? null,
    };
  });
}

/** Heartbeat and any ingest prove the device is alive; an outage alert is cleared. */
export async function markDeviceAlive(deviceId: string, now = new Date()) {
  await db.punchDevice.update({ where: { id: deviceId }, data: { lastHeartbeatAt: now, lastSeenAt: now, offlineAlertedAt: null } });
}

type Outcome = { status: PunchLogStatus; attendanceId: string | null; error: string | null };

/**
 * Apply PENDING logs to attendance, one transaction per log (in the given
 * order), so a refused day never blocks the rest of the batch.
 */
export async function processPunchLogs(companyId: string, ids: string[], cache: DayCache = new DayCache()): Promise<Map<string, Outcome>> {
  const results = new Map<string, Outcome>();
  if (!ids.length) return results;
  const settings = await getCompanySettings(companyId);
  for (const id of ids) {
    let outcome: Outcome;
    try {
      outcome = await processOne(companyId, id, settings, cache);
    } catch (error) {
      if (error instanceof SuspendedPunchError) {
        // Flagged, not dropped: the raw punch stays for HR to see.
        outcome = { status: "IGNORED", attendanceId: null, error: error.message };
        await db.punchLog.updateMany({ where: { id, companyId, status: "PENDING" }, data: { status: "IGNORED", error: outcome.error, processedAt: new Date() } });
        results.set(id, outcome);
        continue;
      }
      const readable = describeWriteRefusal(error);
      if (!readable) logError("punch-log", error, { companyId, punchLogId: id });
      outcome = { status: "ERROR", attendanceId: null, error: readable ?? "Could not apply this punch; HR can correct the day" };
      await db.punchLog.updateMany({ where: { id, companyId, status: "PENDING" }, data: { status: "ERROR", error: outcome.error, processedAt: new Date() } });
    }
    results.set(id, outcome);
  }
  return results;
}

async function processOne(companyId: string, id: string, settings: ResolvedSettings, cache: DayCache): Promise<Outcome> {
  return db.$transaction(async (tx) => {
    const log = await tx.punchLog.findFirst({ where: { id, companyId } });
    if (!log || log.status !== "PENDING" || !log.employeeId) {
      return { status: log?.status ?? "ERROR", attendanceId: log?.attendanceId ?? null, error: log?.error ?? null };
    }
    await tx.$queryRaw`SELECT id FROM Employee WHERE id=${log.employeeId} AND companyId=${companyId} FOR UPDATE`;
    const employee = await tx.employee.findFirst({ where: { id: log.employeeId, companyId }, select: { status: true } });
    if (!employee || !["ACTIVE", "ON_LEAVE"].includes(employee.status)) throw new ApiError(409, INACTIVE_MESSAGE);
    const attendanceId = await applyPunchToDay(tx, {
      companyId, employeeId: log.employeeId, punchedAt: log.punchedAt,
      direction: log.direction, source: log.source, settings, cache,
    });
    await tx.punchLog.update({ where: { id }, data: { status: "PROCESSED", attendanceId, error: null, processedAt: new Date() } });
    return { status: "PROCESSED" as const, attendanceId, error: null };
  });
}

/** Which attendance day a punch belongs to, and how it changes that day. */
export function planPunch(input: {
  punchedAt: Date;
  direction: PunchDirection;
  minuteOfDay: number;
  today: Date;
  yesterday: Date;
  todayRecord: { checkInAt: Date | null } | null;
  yesterdayRecord: { checkInAt: Date | null; checkOutAt: Date | null } | null;
  /** Shift of yesterday's attendance day (night-shift attribution). */
  priorShift: { startTime: string; endTime: string } | null;
}): { date: Date; role: "IN" | "OUT" | "MERGE" } | { error: string } {
  const { punchedAt: at, minuteOfDay: minute, todayRecord: t, yesterdayRecord: y, priorShift } = input;
  const window = priorShift ? shiftWindow(priorShift.startTime, priorShift.endTime) : null;
  const overnight = !!window && window.end > 1440;
  const tail = inOvernightTail(priorShift, minute);
  const yesterdayOpenNight = !!y?.checkInAt && overnight && y.checkInAt <= at && at.getTime() - y.checkInAt.getTime() <= MAX_OPEN_MS
    && minute < Math.min(1440, window!.end - 1440 + NIGHT_GRACE_MINUTES);
  if (input.direction === "IN") return { date: tail ? input.yesterday : input.today, role: "IN" };
  if (input.direction === "OUT") {
    if (t?.checkInAt && t.checkInAt <= at && !(tail && y?.checkInAt)) return { date: input.today, role: "OUT" };
    if (y?.checkInAt && y.checkInAt <= at && at.getTime() - y.checkInAt.getTime() <= MAX_OPEN_MS && (yesterdayOpenNight || tail)) {
      return { date: input.yesterday, role: "OUT" };
    }
    if (t?.checkInAt && t.checkInAt <= at) return { date: input.today, role: "OUT" };
    return { error: NO_CHECK_IN_MESSAGE };
  }
  // UNKNOWN: first punch of the day is IN, later punches move OUT.
  if (tail || (yesterdayOpenNight && !t?.checkInAt)) return { date: input.yesterday, role: "MERGE" };
  return { date: input.today, role: "MERGE" };
}

/** New check-in/out of a day after one punch ("first IN, last OUT"). */
export function mergePunch(
  current: { checkInAt: Date | null; checkOutAt: Date | null },
  at: Date,
  role: "IN" | "OUT" | "MERGE",
): { checkInAt: Date | null; checkOutAt: Date | null } {
  const max = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);
  const { checkInAt: inAt, checkOutAt: outAt } = current;
  if (role === "IN") {
    return !inAt || at < inAt ? { checkInAt: at, checkOutAt: outAt && outAt <= at ? null : outAt } : current;
  }
  if (role === "OUT") return { checkInAt: inAt, checkOutAt: max(outAt, at) };
  if (!inAt) return { checkInAt: at, checkOutAt: outAt && outAt > at ? outAt : null };
  if (at < inAt) return { checkInAt: at, checkOutAt: max(outAt, inAt) };
  if (at.getTime() === inAt.getTime()) return current;
  return { checkInAt: inAt, checkOutAt: max(outAt, at) };
}

/** Apply one machine punch to its attendance day; returns the record id. */
async function applyPunchToDay(tx: Prisma.TransactionClient, input: {
  companyId: string; employeeId: string; punchedAt: Date; direction: PunchDirection; source: AttendanceSource; settings: ResolvedSettings; cache: DayCache;
}): Promise<string> {
  const { companyId, employeeId, punchedAt: at, settings, cache } = input;
  const tz = settings.timezone;
  const today = dateOnlyInTimeZone(at, tz);
  const yesterday = addCalendarDays(today, -1);
  const [todayRecord, yesterdayRecord] = await Promise.all([
    tx.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date: today } } }),
    tx.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date: yesterday } } }),
  ]);
  const priorShift = yesterdayRecord?.shiftTypeId
    ? await tx.shiftType.findFirst({ where: { id: yesterdayRecord.shiftTypeId, companyId } })
    : (await cache.day(companyId, employeeId, yesterday)).shift;
  const plan = planPunch({
    punchedAt: at, direction: input.direction, minuteOfDay: minutesSinceMidnight(at, tz), today, yesterday,
    todayRecord, yesterdayRecord, priorShift,
  });
  if ("error" in plan) throw new ApiError(409, plan.error);
  if (await isDateInLockedPayroll(companyId, plan.date)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);
  const existing = plan.date.getTime() === today.getTime() ? todayRecord : yesterdayRecord;
  if (existing?.status === "ON_LEAVE") throw new ApiError(409, ON_LEAVE_MESSAGE);
  const suspended = await cache.suspension(companyId, employeeId, plan.date);
  if (suspended) throw new SuspendedPunchError(suspended.caseNo);

  const shift = existing?.shiftTypeId
    ? await tx.shiftType.findFirst({ where: { id: existing.shiftTypeId, companyId } })
    : plan.date.getTime() === yesterday.getTime() ? priorShift : (await cache.day(companyId, employeeId, plan.date)).shift;
  const merged = mergePunch({ checkInAt: existing?.checkInAt ?? null, checkOutAt: existing?.checkOutAt ?? null }, at, plan.role);
  if (existing && merged.checkInAt?.getTime() === existing.checkInAt?.getTime() && merged.checkOutAt?.getTime() === existing.checkOutAt?.getTime()) {
    return existing.id; // e.g. a second IN after the first: nothing changes.
  }

  await tx.attendanceRecord.createMany({ data: [{ companyId, employeeId, date: plan.date, shiftTypeId: shift?.id }], skipDuplicates: true });
  const record = await tx.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId, date: plan.date } } });
  if (record.status === "ON_LEAVE") throw new ApiError(409, ON_LEAVE_MESSAGE);
  const day = await computeDay(tx, {
    companyId, employeeId, date: plan.date, shift, settings,
    checkInAt: merged.checkInAt, checkOutAt: merged.checkOutAt,
    appliedGraceMinutes: record.appliedGraceMinutes ?? shift?.graceMinutes ?? settings.lateRules.graceMinutes,
    cache,
  });
  await tx.attendanceRecord.update({
    where: { id: record.id },
    data: {
      checkInAt: merged.checkInAt, checkOutAt: merged.checkOutAt, shiftTypeId: shift?.id ?? record.shiftTypeId,
      appliedGraceMinutes: record.appliedGraceMinutes ?? shift?.graceMinutes ?? settings.lateRules.graceMinutes,
      ...(record.checkInAt ? {} : { source: input.source }),
      status: day.status, lateMinutes: day.lateMinutes, earlyLeaveMinutes: day.earlyLeaveMinutes,
      workedMinutes: day.workedMinutes, otMinutes: day.otMinutes, notes: day.notes ?? record.notes,
    },
  });
  if (day.pair) await syncOvertime(tx, { companyId, employeeId, date: plan.date, shift, settings, computed: day.pair, reason: day.notes });
  return record.id;
}

type Pair = Awaited<ReturnType<typeof computePunchPair>>;

/**
 * Status and minutes of a day from its check-in/out, exactly as the live
 * punch computes them: check-in only → late arrival; both → computePunchPair.
 */
export async function computeDay(tx: Pick<Prisma.TransactionClient, "attendanceRecord" | "gatePass" | "leaveRequest">, input: {
  companyId: string; employeeId: string; date: Date; shift: ShiftType | null; settings: ResolvedSettings;
  checkInAt: Date | null; checkOutAt: Date | null; appliedGraceMinutes?: number | null;
  /** Batch memo of day resolution (machine ingest); a fresh one otherwise. */
  cache?: DayCache;
}) {
  const { companyId, employeeId, date, shift, settings } = input;
  const cache = input.cache ?? new DayCache();
  // An approved half-day leave covers the other half of the shift: no late
  // arrival or early leave is counted and the day stays HALF_DAY.
  const halfDay = !!(input.checkInAt && await approvedHalfDayLeave(tx, companyId, employeeId, date));
  const lateCount = await tx.attendanceRecord.count({
    where: { employeeId, companyId, status: "LATE", date: { gte: monthStart(date.toISOString().slice(0, 7)), lt: date } },
  });
  if (input.checkInAt && input.checkOutAt) {
    const passes = await tx.gatePass.findMany({ where: { employeeId, date, status: { in: ["PENDING", "APPROVED"] } } });
    const pair = await computePunchPair({
      companyId, employeeId, date, settings, existingLateCountThisMonth: lateCount,
      unpaidMinutes: passes.reduce((sum, p) => sum + (p.paid ? 0 : p.minutes), 0),
      shift: shift && input.appliedGraceMinutes != null ? { ...shift, graceMinutes: input.appliedGraceMinutes } : shift,
      checkInAt: input.checkInAt, checkOutAt: input.checkOutAt,
    });
    // Below the half-day minimum the worked half stays ABSENT (see computePunchPair).
    if (halfDay) Object.assign(pair, { status: pair.status === "ABSENT" ? "ABSENT" : "HALF_DAY", lateMinutes: 0, earlyLeaveMinutes: 0, isEscalation: false });
    return { ...pair, pair: pair as Pair | null };
  }
  if (input.checkInAt) {
    // Employee-aware, like the app punch: plant holidays and rotation week-offs.
    const holiday = await cache.holiday(companyId, employeeId, date);
    const weekOff = !holiday && dayIsWeekOff(await cache.day(companyId, employeeId, date), date, settings.weekOffDay, shift?.workingDays ?? 6);
    let late = { lateMinutes: 0, isLate: false, isEscalation: false };
    if (shift && !holiday && !weekOff && !halfDay) {
      const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
      late = computeLateArrival(parseHHMM(shift.startTime), input.checkInAt, {
        ...settings.lateRules,
        graceMinutes: graceMinutesForShift(input.appliedGraceMinutes ?? shift.graceMinutes, settings.lateRules.graceMinutes),
      }, lateCount, settings.timezone, win.end);
    }
    return {
      status: (holiday ? "HOLIDAY" : halfDay ? "HALF_DAY" : late.isLate ? "LATE" : "PRESENT") as Pair["status"] | "ABSENT",
      lateMinutes: late.lateMinutes, earlyLeaveMinutes: 0, workedMinutes: 0, otMinutes: 0,
      notes: late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null,
      pair: null as Pair | null,
    };
  }
  return { status: "ABSENT" as Pair["status"] | "ABSENT", lateMinutes: 0, earlyLeaveMinutes: 0, workedMinutes: 0, otMinutes: 0, notes: null, pair: null as Pair | null };
}

/**
 * Keep the day's overtime log in step with its punches, as checkout does:
 * a pre-approved request is filled in, auto-detected OT is drafted (or
 * approved when no pre-approval is required), and stale OT is cleared.
 * Paid overtime is never touched.
 */
export async function syncOvertime(tx: Prisma.TransactionClient, input: {
  companyId: string; employeeId: string; date: Date; shift: ShiftType | null; settings: ResolvedSettings; computed: Pair | null; reason?: string | null;
}) {
  const { companyId, employeeId, date, shift, settings } = input;
  const ot = input.computed?.otMinutes ?? 0;
  const paid = await tx.overtimeLog.findFirst({ where: { companyId, employeeId, date, status: "PAID" }, select: { id: true } });
  if (paid) return;
  // HR already decided this day's extra time on an hour-extension request
  // (paid minutes and/or comp-off). Recomputed punches never re-create or
  // raise that overtime: comp-off minutes are not paid a second time.
  const extension = await approvedHourExtension(tx, companyId, employeeId, date);
  if (extension) {
    const allowed = Math.max(0, ot - extension.compOffMinutes);
    const decided = await tx.overtimeLog.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (decided && decided.status !== "PAID" && decided.actualMinutes > allowed) {
      if (allowed > 0) await tx.overtimeLog.update({ where: { id: decided.id }, data: { actualMinutes: allowed } });
      else await tx.overtimeLog.delete({ where: { id: decided.id } });
    }
    return;
  }
  const preApproved = await tx.overtimeLog.findFirst({ where: { employeeId, date, status: "APPROVED", plannedMinutes: { not: null } } });
  if (preApproved) {
    await tx.overtimeLog.update({
      where: { id: preApproved.id },
      data: {
        actualMinutes: Math.min(ot, preApproved.plannedMinutes ?? 0), shiftTypeId: preApproved.shiftTypeId ?? shift?.id, payslipId: null,
        ...(ot > 0 && input.computed ? { otType: input.computed.otType ?? preApproved.otType, multiplier: input.computed.otMultiplier } : {}),
      },
    });
    return;
  }
  if (!settings.otRules.autoDetectFromAttendance) return;
  if (ot > 0 && input.computed) {
    const approved = !settings.otRules.requirePreApproval;
    const now = new Date();
    await tx.overtimeLog.upsert({
      where: { employeeId_date: { employeeId, date } },
      create: {
        companyId, employeeId, date, shiftTypeId: shift?.id, otType: input.computed.otType ?? "WEEKDAY",
        actualMinutes: ot, multiplier: input.computed.otMultiplier,
        status: approved ? "APPROVED" : "AUTO_DRAFT", approvedAt: approved ? now : null, reason: input.reason ?? null,
      },
      update: {
        actualMinutes: ot, otType: input.computed.otType ?? "WEEKDAY", multiplier: input.computed.otMultiplier,
        status: approved ? "APPROVED" : "AUTO_DRAFT", approvedAt: approved ? now : null, approvedById: null, payslipId: null,
        reason: input.reason ?? null,
      },
    });
  } else {
    await tx.overtimeLog.deleteMany({ where: { employeeId, date, status: { in: ["AUTO_DRAFT", "APPROVED"] }, plannedMinutes: null } });
  }
}

// ---------- Device health ----------

export type DeviceHealth = "online" | "offline" | "never" | "disabled";

/** Online when a heartbeat, punch or kiosk request arrived within 2 × the interval. */
export function deviceHealth(
  device: { isActive: boolean; heartbeatIntervalMin: number; lastHeartbeatAt: Date | null; lastSeenAt: Date | null },
  lastPunchAt: Date | null,
  now = new Date(),
): { status: DeviceHealth; lastActivityAt: Date | null } {
  const times = [device.lastHeartbeatAt, device.lastSeenAt, lastPunchAt].filter((d): d is Date => !!d);
  const lastActivityAt = times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
  if (!device.isActive) return { status: "disabled", lastActivityAt };
  if (!lastActivityAt) return { status: "never", lastActivityAt };
  const limit = 2 * Math.max(1, device.heartbeatIntervalMin) * 60_000;
  return { status: now.getTime() - lastActivityAt.getTime() <= limit ? "online" : "offline", lastActivityAt };
}

// ---------- Session-side scoping for device screens ----------

/**
 * Devices a session may manage: every device for an unrestricted user,
 * otherwise only devices linked to the user's plants (fails closed, like
 * plant-scope.ts: an unlinked device is not at an allowed plant).
 */
export async function deviceScopeWhere(
  session: { companyId: string; role: string; sub: string; employeeId?: string | null },
  scope: "NONE" | "OWN" | "TEAM" | "PLANT" | "COMPANY",
): Promise<Prisma.PunchDeviceWhereInput> {
  const ids = await plantIdsFor(session);
  if (ids) return { companyId: session.companyId, locationId: { in: ids } };
  if (scope === "COMPANY") return { companyId: session.companyId };
  if (scope === "PLANT" && session.employeeId) {
    const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
    if (own?.locationId) return { companyId: session.companyId, locationId: own.locationId };
  }
  return { companyId: session.companyId, id: { in: [] } };
}

/** Device types that may push punches (a face kiosk punches through /api/punch). */
export const MACHINE_TYPES = ["BIOMETRIC_MACHINE", "RFID_READER", "PIN_TERMINAL"] as const;

/** Counts for an ingest/import response. Re-sent rows count only as resent. */
export function summarisePunchResults(results: ReadonlyArray<{ status: string; resent: boolean }>) {
  const count = (status: string) => results.filter((r) => r.status === status && !r.resent).length;
  return {
    received: results.length,
    stored: results.filter((r) => r.status !== "INVALID" && !r.resent).length,
    resent: results.filter((r) => r.resent).length,
    processed: count("PROCESSED"),
    duplicate: count("DUPLICATE"),
    unmatched: count("UNMATCHED"),
    error: count("ERROR"),
    invalid: count("INVALID"),
  };
}
