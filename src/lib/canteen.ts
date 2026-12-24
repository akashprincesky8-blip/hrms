import type { CanteenMeal, Prisma } from "@prisma/client";
import { ApiError } from "./errors";
import { lockKey } from "./db-lock";
import { addCalendarDays } from "./utils";

/**
 * Canteen meals, rates and consumption.
 *
 *   CanteenMeal         a meal code and its employee rate (plus the employer's
 *                       subsidy) per plant (locationId null = every plant),
 *                       effective for a date range. HR proposes it (PENDING)
 *                       and the CANTEEN_POLICY approval makes it APPROVED; the
 *                       previous approved rate of the same code and plant is
 *                       closed the day before the new one starts.
 *   CanteenConsumption  meals an employee took on a date (one row per
 *                       employee, date and meal code) with the rate and amount
 *                       snapshotted when recorded. Payroll deducts the
 *                       unbilled rows of the month and stamps `payslipId`;
 *                       unbilled rows of earlier, already settled months
 *                       follow as arrears (canteenArrears). A full and final
 *                       settlement recovers what is left and stamps
 *                       `exitCaseId` instead; payroll never bills those.
 *
 * Rate for a consumption: the APPROVED meal of that code effective on the date
 * for the employee's plant; a plant-specific rate beats an all-plants one.
 */

type Tx = Prisma.TransactionClient;
type LockTx = Parameters<typeof lockKey>[0];
type ReadClient = Pick<Tx, "canteenMeal">;

export const CANTEEN_MEAL_ENTITY = "CanteenMeal";
export const CANTEEN_LINK = "/canteen";
export const MEAL_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{0,19}$/;
export const MAX_QUANTITY = 20;
export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_LENGTH = 1_000_000;

export function normalizeMealCode(code: string) {
  return code.trim().toUpperCase();
}

export const roundPaise = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Serialise rate changes and approvals of one meal code at one plant ("*" = all plants). */
export function lockMealCode(tx: LockTx, companyId: string, code: string, locationId: string | null) {
  return lockKey(tx, `canteen:${companyId}:${code}:${locationId ?? "*"}`);
}

/**
 * APPROVED rates of the same code and plant that a rate for [from, to] would
 * clash with. A rate that started earlier is not a clash (approval closes it
 * the day before `from`); one starting on or after `from` and overlapping is.
 */
export async function clashingRates(client: ReadClient, meal: Pick<CanteenMeal, "companyId" | "code" | "locationId" | "effectiveFrom" | "effectiveTo"> & { id?: string }) {
  return client.canteenMeal.findMany({
    where: {
      companyId: meal.companyId, code: meal.code, locationId: meal.locationId, status: "APPROVED",
      ...(meal.id ? { id: { not: meal.id } } : {}),
      effectiveFrom: { gte: meal.effectiveFrom, ...(meal.effectiveTo ? { lte: meal.effectiveTo } : {}) },
    },
    select: { id: true, effectiveFrom: true, effectiveTo: true },
    orderBy: { effectiveFrom: "asc" },
  });
}

export function clashMessage(clash: { effectiveFrom: Date; effectiveTo: Date | null }) {
  return `An approved rate for this meal and plant already applies from ${iso(clash.effectiveFrom)}${clash.effectiveTo ? ` to ${iso(clash.effectiveTo)}` : ""}. Choose a start date before it, or after it ends.`;
}

/** The earlier APPROVED rate (same code and plant) still running on `from`, which approval of a new rate closes. */
export async function rateToClose(client: ReadClient, meal: Pick<CanteenMeal, "companyId" | "code" | "locationId" | "effectiveFrom"> & { id?: string }) {
  return client.canteenMeal.findFirst({
    where: {
      companyId: meal.companyId, code: meal.code, locationId: meal.locationId, status: "APPROVED",
      ...(meal.id ? { id: { not: meal.id } } : {}),
      effectiveFrom: { lt: meal.effectiveFrom },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: meal.effectiveFrom } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });
}

/** Last day the earlier rate stays in force when a new one starts on `from`. */
export const closingDay = (from: Date) => addCalendarDays(from, -1);

/**
 * The APPROVED rate of a meal code on a date for an employee's plant:
 * plant-specific first, then all-plants. Null when none applies.
 */
export async function resolveMealRate(client: ReadClient, companyId: string, code: string, date: Date, locationId: string | null): Promise<CanteenMeal | null> {
  const candidates = await client.canteenMeal.findMany({
    where: {
      companyId, code, status: "APPROVED", effectiveFrom: { lte: date },
      AND: [
        { OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] },
        { OR: locationId ? [{ locationId }, { locationId: null }] : [{ locationId: null }] },
      ],
    },
    orderBy: { effectiveFrom: "desc" },
  });
  return (locationId ? candidates.find((meal) => meal.locationId === locationId) : undefined) ?? candidates.find((meal) => meal.locationId === null) ?? null;
}

/** Rate and amount for `quantity` meals, or a 409 when no approved rate applies. */
export async function priceMeal(client: ReadClient, input: { companyId: string; code: string; date: Date; locationId: string | null; quantity: number }) {
  const meal = await resolveMealRate(client, input.companyId, input.code, input.date, input.locationId);
  if (!meal) throw new ApiError(409, `No approved rate for meal ${input.code} on ${iso(input.date)} at this employee's plant`);
  const rate = Number(meal.employeeRate);
  return { meal, rate, amount: roundPaise(rate * input.quantity) };
}

// ---------- CSV import ----------

export interface CanteenCsvRow { line: number; employeeCode: string; date: string; mealCode: string; quantity: number }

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

/** DD-MM-YYYY or DD/MM/YYYY to YYYY-MM-DD; YYYY-MM-DD passes through. */
export function normalizeCsvDate(value: string): string {
  const v = value.trim();
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  return v;
}

/**
 * Parse `employeeCode,date,mealCode,quantity` (quantity optional, default 1).
 * A first line naming the columns is skipped. Shape problems are reported
 * per line and the rest of the file still counts.
 */
export function parseCanteenCsv(text: string): { rows: CanteenCsvRow[]; errors: { line: number; error: string }[] } {
  const rows: CanteenCsvRow[] = [];
  const errors: { line: number; error: string }[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const first = lines.find((l) => l.trim()) ?? "";
  const separator = first.includes(";") && !first.includes(",") ? ";" : first.includes("\t") && !first.includes(",") ? "\t" : ",";
  let seenData = false;
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (!raw.trim()) return;
    const [code = "", date = "", meal = "", qty = ""] = splitCsvLine(raw, separator);
    if (!seenData && /employee|code/i.test(code) && /date/i.test(date)) { seenData = true; return; }
    seenData = true;
    if (!code) return void errors.push({ line, error: "Employee code is empty" });
    if (code.length > 40) return void errors.push({ line, error: "Employee code is too long" });
    const day = normalizeCsvDate(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return void errors.push({ line, error: `Date "${date}" is not recognised (use YYYY-MM-DD or DD-MM-YYYY)` });
    const mealCode = normalizeMealCode(meal);
    if (!MEAL_CODE_RE.test(mealCode)) return void errors.push({ line, error: `Meal code "${meal}" is not valid` });
    const quantity = qty === "" ? 1 : Number(qty);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return void errors.push({ line, error: `Quantity must be a whole number from 1 to ${MAX_QUANTITY}` });
    rows.push({ line, employeeCode: code.trim().toUpperCase(), date: day, mealCode, quantity });
  });
  return { rows, errors };
}

// ---------- Payroll ----------

/**
 * Canteen amounts payroll deducts for a month, per employee id: every
 * consumption dated in [monthStart, monthEnd] not yet billed to a payslip
 * (`payslipId` null) and not recovered in a full and final settlement
 * (`exitCaseId` null), with the row ids so payroll can stamp them.
 *
 * Called by the payroll engine inside its transaction; keep the signature.
 */
export async function canteenDeductions(tx: Tx, companyId: string, monthStart: Date, monthEnd: Date): Promise<Map<string, { amount: number; entryIds: string[] }>> {
  const from = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth(), monthStart.getUTCDate()));
  const to = new Date(Date.UTC(monthEnd.getUTCFullYear(), monthEnd.getUTCMonth(), monthEnd.getUTCDate()));
  const rows = await tx.canteenConsumption.findMany({
    where: { companyId, payslipId: null, exitCaseId: null, date: { gte: from, lte: to } },
    select: { id: true, employeeId: true, amount: true },
    orderBy: [{ employeeId: "asc" }, { date: "asc" }],
  });
  const result = new Map<string, { amount: number; entryIds: string[] }>();
  for (const row of rows) {
    const entry = result.get(row.employeeId) ?? { amount: 0, entryIds: [] };
    entry.amount = roundPaise(entry.amount + Number(row.amount));
    entry.entryIds.push(row.id);
    result.set(row.employeeId, entry);
  }
  return result;
}

/** Run statuses after which a month's own payroll can no longer bill its canteen rows. */
const SETTLED_RUN_STATUSES = new Set(["COMPLETED", "LOCKED"]);

/**
 * Canteen arrears: unbilled consumption (`payslipId` null, and not recovered
 * in a full and final settlement: `exitCaseId` null) dated BEFORE
 * `monthStart` that its own month's payroll will never bill, per employee. A
 * row qualifies only when its month's run is COMPLETED or LOCKED (entered
 * late, or left unbilled because it did not fit that month's pay) or that
 * month has no run at all. A month whose run is DRAFT, PROCESSING or FAILED
 * keeps its rows for that run. Payroll bills arrears on a separate line and
 * stamps `payslipId` with the same `payslipId IS NULL` guard as the month's
 * own rows, so a row is never billed twice; discarding the run releases them.
 *
 * Kept separate from canteenDeductions(), whose contract (the month's own
 * rows only) other callers rely on.
 */
export async function canteenArrears(tx: Tx, companyId: string, monthStart: Date): Promise<Map<string, { amount: number; entryIds: string[]; months: string[] }>> {
  const from = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth(), monthStart.getUTCDate()));
  const rows = await tx.canteenConsumption.findMany({
    where: { companyId, payslipId: null, exitCaseId: null, date: { lt: from } },
    select: { id: true, employeeId: true, amount: true, date: true },
    orderBy: [{ employeeId: "asc" }, { date: "asc" }, { id: "asc" }],
  });
  const result = new Map<string, { amount: number; entryIds: string[]; months: string[] }>();
  if (!rows.length) return result;
  const months = [...new Set(rows.map((row) => iso(row.date).slice(0, 7)))];
  const runs = await tx.payrollRun.findMany({ where: { companyId, month: { in: months } }, select: { month: true, status: true } });
  const runStatus = new Map(runs.map((run) => [run.month, run.status as string]));
  for (const row of rows) {
    const month = iso(row.date).slice(0, 7);
    const status = runStatus.get(month);
    if (status !== undefined && !SETTLED_RUN_STATUSES.has(status)) continue;
    const entry = result.get(row.employeeId) ?? { amount: 0, entryIds: [], months: [] };
    entry.amount = roundPaise(entry.amount + Number(row.amount));
    entry.entryIds.push(row.id);
    if (!entry.months.includes(month)) entry.months.push(month);
    result.set(row.employeeId, entry);
  }
  return result;
}
