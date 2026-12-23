import type { Prisma, SeparationType } from "@prisma/client";
import { z } from "zod";
import { db } from "./db";
import { ApiError } from "./errors";
import { settlementPrefill } from "./handlers/separation";
import { resolveOpeningBalance, type PriorBalanceLike } from "./leave";
import { compensation } from "./payroll-inputs";
import { pfWages, type SalaryComponent } from "./rules";
import { gratuityPreview } from "./settlement-gratuity";
import { fnfAssets, type FnfAssets } from "./assets";

/**
 * Leave encashment and the computed full & final (F&F) figures.
 *
 * Configuration lives in CompanySettings.payrollJson (both keys optional; the
 * documented defaults below apply when a key or field is missing):
 *
 *   encashment: {
 *     basis:   "BASIC" | "BASIC_DA" | "GROSS"           default "BASIC_DA"
 *     divisor: number | "WORKING_DAYS" | "CALENDAR_DAYS" default "WORKING_DAYS"
 *              (WORKING_DAYS = payrollRules.workingDaysPerMonth,
 *               CALENDAR_DAYS = days in the month of the encashment date)
 *     maxDaysPerYear?:  in-service days per leave year (calendar year, like balances)
 *     minBalanceAfter?: days that must stay in the balance after an in-service encashment
 *   }
 *   fnf: {
 *     noticeBasis:   "BASIC" | "BASIC_DA" | "GROSS"           default "GROSS"
 *     noticeDivisor: number | "WORKING_DAYS" | "CALENDAR_DAYS" default "CALENDAR_DAYS"
 *              (notice shortfall is counted in calendar days)
 *   }
 *
 * Balances: an encashment reserves its days in LeaveBalance.pending while it
 * waits for approval and moves them to `used` when approved (exactly as a
 * leave request does), so the ordinary available figure
 * (entitled + carried forward - used - pending) already excludes PENDING and
 * APPROVED-not-yet-paid encashments, and leave applications cannot spend days
 * that are being encashed.
 */

type Tx = Prisma.TransactionClient;

export const WAGE_BASES = ["BASIC", "BASIC_DA", "GROSS"] as const;
export type WageBasis = (typeof WAGE_BASES)[number];
const divisorSchema = z.union([z.number().positive().max(31), z.enum(["WORKING_DAYS", "CALENDAR_DAYS"])]);
export type Divisor = z.infer<typeof divisorSchema>;

export const encashmentPolicySchema = z.object({
  basis: z.enum(WAGE_BASES).default("BASIC_DA"),
  divisor: divisorSchema.default("WORKING_DAYS"),
  maxDaysPerYear: z.number().positive().max(366).optional(),
  minBalanceAfter: z.number().nonnegative().max(366).optional(),
});
export type EncashmentPolicy = z.infer<typeof encashmentPolicySchema>;

export const fnfPolicySchema = z.object({
  noticeBasis: z.enum(WAGE_BASES).default("GROSS"),
  noticeDivisor: divisorSchema.default("CALENDAR_DAYS"),
});
export type FnfPolicy = z.infer<typeof fnfPolicySchema>;

export const DEFAULT_ENCASHMENT_POLICY: EncashmentPolicy = encashmentPolicySchema.parse({});
export const DEFAULT_FNF_POLICY: FnfPolicy = fnfPolicySchema.parse({});

const BASIS_LABELS: Record<WageBasis, string> = { BASIC: "basic", BASIC_DA: "basic + DA", GROSS: "gross" };

/** Policies from the raw stored payrollJson. A malformed key falls back to the defaults rather than breaking payroll screens. */
export function readPolicies(payrollJson: unknown): { encashment: EncashmentPolicy; fnf: FnfPolicy; workingDaysPerMonth: number } {
  const raw = (payrollJson && typeof payrollJson === "object" ? payrollJson : {}) as Record<string, unknown>;
  const encashment = encashmentPolicySchema.safeParse(raw.encashment ?? {});
  const fnf = fnfPolicySchema.safeParse(raw.fnf ?? {});
  const wd = Number(raw.workingDaysPerMonth);
  return {
    encashment: encashment.success ? encashment.data : DEFAULT_ENCASHMENT_POLICY,
    fnf: fnf.success ? fnf.data : DEFAULT_FNF_POLICY,
    workingDaysPerMonth: Number.isFinite(wd) && wd >= 1 && wd <= 31 ? wd : 26,
  };
}

export async function loadPolicies(client: Pick<Tx, "companySettings">, companyId: string) {
  const settings = await client.companySettings.findUnique({ where: { companyId }, select: { payrollJson: true } });
  return readPolicies(settings?.payrollJson);
}

// ---------- Pure computation ----------

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Days in the calendar month of a date (UTC calendar dates). */
export function daysInMonth(on: Date): number {
  return new Date(Date.UTC(on.getUTCFullYear(), on.getUTCMonth() + 1, 0)).getUTCDate();
}

/** Monthly wage on a basis: basic; basic + DA (PF wages); or gross = basic + every earning, as payroll pays it. */
export function monthlyWage(basis: WageBasis, basic: number, components: SalaryComponent[]): number {
  if (basis === "BASIC") return round2(basic);
  if (basis === "BASIC_DA") return round2(pfWages(basic, components));
  let gross = 0;
  for (const c of components) {
    if (c.type !== "EARNING") continue;
    gross += round2(c.calcType === "FIXED" ? c.value : (basic * c.value) / 100);
  }
  if (!components.some((c) => c.type === "EARNING" && c.code === "BASIC")) gross += basic;
  return round2(gross);
}

export function resolveDivisor(divisor: Divisor, workingDaysPerMonth: number, monthDays: number): { value: number; label: string } {
  if (divisor === "WORKING_DAYS") return { value: workingDaysPerMonth, label: `${workingDaysPerMonth} working days` };
  if (divisor === "CALENDAR_DAYS") return { value: monthDays, label: `${monthDays} calendar days` };
  return { value: divisor, label: `${divisor} days` };
}

export interface DayRateInput {
  basic: number;
  components: SalaryComponent[];
  basis: WageBasis;
  divisor: Divisor;
  workingDaysPerMonth: number;
  monthDays: number;
  days: number;
}

/** Wage per day × days, rounded to paise; the rate is rounded first so the working can be re-checked by hand. */
export function dayRateAmount(input: DayRateInput) {
  if (!(input.basic > 0)) throw new ApiError(409, "Verify the employee's basic salary before computing this amount");
  if (!(input.days >= 0)) throw new ApiError(400, "Days must be zero or more");
  const wage = monthlyWage(input.basis, input.basic, input.components);
  const divisor = resolveDivisor(input.divisor, input.workingDaysPerMonth, input.monthDays);
  if (!(divisor.value > 0)) throw new ApiError(409, "The configured day divisor must be more than zero");
  const ratePerDay = round2(wage / divisor.value);
  const amount = round2(ratePerDay * input.days);
  return {
    ratePerDay,
    amount,
    basisJson: {
      basis: input.basis,
      wage,
      divisor: divisor.value,
      divisorRule: input.divisor,
      days: input.days,
      ratePerDay,
      // ASCII only: the working is stored in JSON and printed on PDFs.
      formula: `${BASIS_LABELS[input.basis]} INR ${wage.toFixed(2)} / ${divisor.label} = INR ${ratePerDay.toFixed(2)} a day x ${input.days} day(s) = INR ${amount.toFixed(2)}`,
    },
  };
}

/** Encashment amount for `days` under the company policy. */
export function computeEncashment(input: { basic: number; components: SalaryComponent[]; policy: EncashmentPolicy; workingDaysPerMonth: number; days: number; monthDays: number }) {
  return dayRateAmount({
    basic: input.basic, components: input.components, basis: input.policy.basis, divisor: input.policy.divisor,
    workingDaysPerMonth: input.workingDaysPerMonth, monthDays: input.monthDays, days: input.days,
  });
}

/** In-service limits; returns the refusal message or null. */
export function encashmentLimitError(input: { days: number; available: number; policy: EncashmentPolicy; encashedThisYear: number }): string | null {
  const { days, available, policy } = input;
  if (!(days > 0)) return "Enter the number of days to encash";
  if (days > available) return `Only ${available} day(s) can be encashed from this balance`;
  if (policy.minBalanceAfter != null && available - days < policy.minBalanceAfter)
    return `At least ${policy.minBalanceAfter} day(s) must remain after encashment; you can encash up to ${Math.max(0, available - policy.minBalanceAfter)} day(s)`;
  if (policy.maxDaysPerYear != null && input.encashedThisYear + days > policy.maxDaysPerYear)
    return `Encashment is limited to ${policy.maxDaysPerYear} day(s) a year; ${input.encashedThisYear} already requested or paid this year`;
  return null;
}

/** Indian financial year of a date, e.g. 2026-27. */
export function financialYear(on: Date): string {
  const y = on.getUTCMonth() >= 3 ? on.getUTCFullYear() : on.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

// ---------- Wages ----------

export interface Wages {
  basic: number;
  dearnessAllowance: number;
  gross: number;
  components: SalaryComponent[];
  source: "SALARY_REVISION" | "EMPLOYEE_SALARY" | "EMPLOYEE_BASE_SALARY";
}

/**
 * The wage payroll pays from on a date, resolved like the gratuity preview:
 * the latest basic revision effective on or before the date, else the assigned
 * salary's basic, else Employee.baseSalary. Fails closed on missing wages.
 */
export async function wagesOn(tx: Pick<Tx, "employee" | "employeeSalary" | "salaryRevision">, employeeId: string, on: Date): Promise<Wages> {
  const missing = () => new ApiError(409, "Verify the employee's basic salary (and salary structure) before computing this amount");
  const [employee, salary, revision] = await Promise.all([
    tx.employee.findUnique({ where: { id: employeeId }, select: { baseSalary: true } }),
    tx.employeeSalary.findUnique({ where: { employeeId }, include: { structure: true } }),
    tx.salaryRevision.findFirst({ where: { employeeId, effectiveFrom: { lte: on } }, orderBy: { effectiveFrom: "desc" }, select: { basicAmount: true } }),
  ]);
  if (salary && salary.effectiveFrom > on) throw missing();
  const basic = Number(revision?.basicAmount ?? salary?.basicAmount ?? employee?.baseSalary ?? 0);
  if (!Number.isFinite(basic) || !(basic > 0)) throw missing();
  const { components, gross } = compensation(basic, salary ? salary.structure.componentsJson : []);
  return {
    basic, components, gross,
    dearnessAllowance: round2(pfWages(basic, components) - basic),
    source: revision ? "SALARY_REVISION" : salary ? "EMPLOYEE_SALARY" : "EMPLOYEE_BASE_SALARY",
  };
}

// ---------- Balances ----------

type LeaveTypeRow = { id: string; annualQuota: unknown; accrualPerMonth: unknown; isCarryForward: boolean; maxCarryForward: unknown };

function leaveTypeTerms(type: LeaveTypeRow) {
  return { annualQuota: Number(type.annualQuota), accrualPerMonth: Number(type.accrualPerMonth), isCarryForward: type.isCarryForward, maxCarryForward: Number(type.maxCarryForward) };
}

/** Opening balance for a year with no row yet, the same way leave applications create it. */
async function openingFor(tx: Pick<Tx, "employee" | "leaveBalance">, employeeId: string, type: LeaveTypeRow, year: number) {
  const [employee, prior] = await Promise.all([
    tx.employee.findUnique({ where: { id: employeeId }, select: { dateOfJoining: true, createdAt: true } }),
    tx.leaveBalance.findMany({ where: { employeeId, leaveTypeId: type.id, year: { lt: year } } }),
  ]);
  const rows = new Map<number, PriorBalanceLike>(prior.map((b) => [b.year, { entitled: Number(b.entitled), carriedForward: Number(b.carriedForward), used: Number(b.used), pending: Number(b.pending) }]));
  const firstYear = employee ? Math.max(employee.dateOfJoining.getUTCFullYear(), employee.createdAt.getUTCFullYear()) : year;
  return resolveOpeningBalance(leaveTypeTerms(type), year, employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1)), rows, firstYear);
}

export interface EncashableBalance {
  year: number;
  balanceId: string | null;
  entitled: number;
  carriedForward: number;
  used: number;
  pending: number;
  /** entitled + carried forward - used - pending, never negative. Pending/approved encashments are already in pending/used. */
  available: number;
  projected: boolean;
}

/** Days of a leave type that can still be encashed on a date (leave year = calendar year of `on`). */
export async function encashableBalance(tx: Pick<Tx, "employee" | "leaveBalance" | "leaveType">, employeeId: string, leaveTypeId: string, on: Date): Promise<EncashableBalance> {
  const year = on.getUTCFullYear();
  const type = await tx.leaveType.findUnique({ where: { id: leaveTypeId } });
  if (!type) throw new ApiError(404, "Leave type not found");
  const row = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });
  const b = row
    ? { entitled: Number(row.entitled), carriedForward: Number(row.carriedForward), used: Number(row.used), pending: Number(row.pending) }
    : { ...(await openingFor(tx, employeeId, type, year)), used: 0, pending: 0 };
  const available = Math.max(0, Math.round((b.entitled + b.carriedForward - b.used - b.pending) * 100) / 100);
  return { year, balanceId: row?.id ?? null, ...b, available, projected: !row };
}

/** The balance row for the year, created with its opening balance when missing, locked for update. */
export async function lockBalanceRow(tx: Tx, employeeId: string, leaveTypeId: string, year: number) {
  let row = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });
  if (!row) {
    const type = await tx.leaveType.findUniqueOrThrow({ where: { id: leaveTypeId } });
    const opening = await openingFor(tx, employeeId, type, year);
    try {
      row = await tx.leaveBalance.create({ data: { employeeId, leaveTypeId, year, entitled: opening.entitled, carriedForward: opening.carriedForward } });
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      row = await tx.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });
    }
  }
  await tx.$queryRaw`SELECT id FROM "LeaveBalance" WHERE id = ${row.id} FOR UPDATE`;
  return tx.leaveBalance.findUniqueOrThrow({ where: { id: row.id } });
}

/** Leave year an encashment row reserved its days in (stored in basisJson). */
export function leaveYearOf(row: { basisJson: Prisma.JsonValue; createdAt: Date }): number {
  const year = (row.basisJson as { leaveYear?: unknown } | null)?.leaveYear;
  return typeof year === "number" ? year : row.createdAt.getUTCFullYear();
}

/** Move an encashment's reserved days: approve (pending -> used) or release (pending -> available). */
export async function settleReservedDays(tx: Tx, row: { employeeId: string; leaveTypeId: string; days: Prisma.Decimal | number; basisJson: Prisma.JsonValue; createdAt: Date }, outcome: "APPROVED" | "RELEASED") {
  const balance = await lockBalanceRow(tx, row.employeeId, row.leaveTypeId, leaveYearOf(row));
  const days = Number(row.days);
  if (Number(balance.pending) + 1e-9 < days) throw new ApiError(409, "The leave balance no longer holds these encashment days; repair the balance before deciding");
  await tx.leaveBalance.update({
    where: { id: balance.id },
    data: outcome === "APPROVED" ? { pending: { decrement: days }, used: { increment: days } } : { pending: { decrement: days } },
  });
}

// ---------- Full & final computation ----------

type FnfClient = Tx | typeof db;

export interface ComputedField {
  /** null: not computed (no data or rule applies); any figure may be entered without a reason. */
  amount: number | null;
  working: string;
}

export interface FnfLeaveLine {
  leaveTypeId: string;
  code: string;
  name: string;
  days: number;
  ratePerDay: number;
  amount: number;
  basisJson: Record<string, unknown>;
}

export type NoticeDirection = "RECOVERY" | "PAYMENT" | "NONE";

/** Who owes notice pay when notice was cut short. */
export function noticeDirection(type: SeparationType | null | undefined): NoticeDirection {
  if (type === "RESIGNATION" || type === "ABSCONDING") return "RECOVERY";
  if (type === "TERMINATION") return "PAYMENT";
  return "NONE";
}

export interface FnfComputed {
  lastDay: string;
  wages: (Omit<Wages, "components">) | null;
  wageError?: string;
  fields: {
    salary: ComputedField & { days?: number; ratePerDay?: number; payslipId?: string | null };
    leave: ComputedField & { lines: FnfLeaveLine[] };
    notice: ComputedField & { shortfallDays?: number; ratePerDay?: number };
    noticePay: ComputedField & { shortfallDays?: number; ratePerDay?: number };
    gratuity: ComputedField;
  };
  /** In-service encashments still pending or approved but unpaid: not part of the F&F figure. */
  inServiceEncashments: { id: string; days: number; amount: number; status: string }[];
  heldSalaries: { rows: { id: string; month: string; reason: string; status: string; netPay: number | null }[]; total: number; working: string };
  advance: { amount: number; count: number; working: string };
  /** Unreturned assets and asset recoveries; `assets.amount` (approved recoveries) is deducted as assetRecovery. */
  assets: FnfAssets;
  /** salary + leave + notice pay + gratuity - notice recovery - advance - approved asset recovery, from the computed figures only. */
  proposedNet: number;
}

export const OVERRIDABLE_FIELDS = ["salary", "leave", "notice", "noticePay", "gratuity"] as const;
export type OverridableField = (typeof OVERRIDABLE_FIELDS)[number];

const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Computed F&F figures with their working, for the employee's recorded last
 * working day. Read-only; prepare() stores them in the breakdown and creates
 * the FNF encashment rows. Asset recovery: approved recoveries only (see
 * src/lib/assets.ts), never a value computed here.
 */
export async function computeFnf(client: FnfClient, input: {
  companyId: string;
  employeeId: string;
  lastDay: Date;
  separation: { type: SeparationType; noticeDays: number; noticeWaivedDays: number; noticeShortfallDays: number } | null;
  gratuity: { amount: number; eligible: boolean; basis: string; reason?: string } | null;
}): Promise<FnfComputed> {
  const tx = client as Tx;
  const { companyId, employeeId, lastDay } = input;
  const month = iso(lastDay).slice(0, 7);
  const monthDays = daysInMonth(lastDay);
  const policies = await loadPolicies(tx, companyId);

  let wages: Wages | null = null;
  let wageError: string | undefined;
  try {
    wages = await wagesOn(tx, employeeId, lastDay);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    wageError = error.message;
  }
  const noWage = (what: string): ComputedField => ({ amount: null, working: `${what} not computed: ${wageError}` });

  // 1. Unpaid salary for days worked in the last month, unless a payslip already covers that month.
  const slip = await tx.payslip.findFirst({ where: { employeeId, payrollRun: { companyId, month } }, select: { id: true, payrollRun: { select: { paidAt: true, status: true } } } });
  let salary: FnfComputed["fields"]["salary"];
  if (slip) {
    salary = { amount: 0, payslipId: slip.id, working: `The ${month} payslip (${slip.payrollRun.paidAt ? "paid" : slip.payrollRun.status.toLowerCase()}) covers the last month; nothing further is due` };
  } else if (!wages) {
    salary = noWage("Unpaid salary");
  } else {
    const from = new Date(`${month}-01T00:00:00.000Z`);
    const records = await tx.attendanceRecord.findMany({ where: { companyId, employeeId, date: { gte: from, lte: lastDay } }, select: { status: true } });
    const days = records.reduce((sum, r) => sum + (["PRESENT", "LATE", "ON_LEAVE", "HOLIDAY"].includes(r.status) ? 1 : r.status === "HALF_DAY" ? 0.5 : 0), 0);
    const r = dayRateAmount({ basic: wages.basic, components: wages.components, basis: "GROSS", divisor: "WORKING_DAYS", workingDaysPerMonth: policies.workingDaysPerMonth, monthDays, days });
    salary = { amount: r.amount, days, ratePerDay: r.ratePerDay, payslipId: null,
      working: `No ${month} payslip: ${days} paid attendance day(s) from ${month}-01 to ${iso(lastDay)} (present, late, leave, holiday; half day = 0.5) at ${r.basisJson.formula}. Estimate: run the final-month payroll for the exact figure` };
  }

  // 2. Leave encashment of every encashable balance on the last day.
  const types = await tx.leaveType.findMany({ where: { companyId, isEncashable: true }, orderBy: { code: "asc" } });
  const lines: FnfLeaveLine[] = [];
  let leave: FnfComputed["fields"]["leave"];
  if (!types.length) {
    leave = { amount: null, lines, working: "No leave type is marked encashable" };
  } else if (!wages) {
    leave = { ...noWage("Leave encashment"), lines };
  } else {
    const parts: string[] = [];
    for (const type of types) {
      const balance = await encashableBalance(tx, employeeId, type.id, lastDay);
      if (!(balance.available > 0)) continue;
      const r = computeEncashment({ basic: wages.basic, components: wages.components, policy: policies.encashment, workingDaysPerMonth: policies.workingDaysPerMonth, days: balance.available, monthDays });
      lines.push({ leaveTypeId: type.id, code: type.code, name: type.name, days: balance.available, ratePerDay: r.ratePerDay, amount: r.amount,
        basisJson: { ...r.basisJson, leaveYear: balance.year, balanceBefore: balance.available } });
      parts.push(`${type.code}: ${r.basisJson.formula}`);
    }
    const amount = round2(lines.reduce((s, l) => s + l.amount, 0));
    leave = { amount, lines, working: parts.length ? parts.join("; ") : `No encashable balance left on ${iso(lastDay)}` };
  }
  const pendingInService = await tx.leaveEncashment.findMany({
    where: { companyId, employeeId, context: "IN_SERVICE", OR: [{ status: "PENDING" }, { status: "APPROVED", payslipId: null }] },
    select: { id: true, days: true, amount: true, status: true },
  });

  // 3. Notice pay: recovery (employee cut notice short) or payment in lieu (employer did).
  const s = input.separation;
  const direction = noticeDirection(s?.type);
  let notice: FnfComputed["fields"]["notice"] = { amount: null, working: "No relieved separation on record; enter the notice recovery from the contract" };
  let noticePay: FnfComputed["fields"]["noticePay"] = { amount: null, working: "No relieved separation on record" };
  if (s) {
    const terms = `notice ${s.noticeDays} day(s), waived ${s.noticeWaivedDays}, shortfall ${s.noticeShortfallDays}`;
    const zeroRecovery = { amount: 0, shortfallDays: s.noticeShortfallDays, working: direction === "RECOVERY" ? `No shortfall (${terms})` : `Not recoverable for this separation type (${terms})` };
    const zeroPay = { amount: 0, shortfallDays: s.noticeShortfallDays, working: direction === "PAYMENT" ? `No shortfall (${terms})` : `No notice pay for this separation type (${terms})` };
    notice = zeroRecovery;
    noticePay = zeroPay;
    if (direction !== "NONE" && s.noticeShortfallDays > 0) {
      if (!wages) {
        const missing = noWage("Notice pay");
        if (direction === "RECOVERY") notice = missing;
        else noticePay = missing;
      } else {
        const r = dayRateAmount({ basic: wages.basic, components: wages.components, basis: policies.fnf.noticeBasis, divisor: policies.fnf.noticeDivisor,
          workingDaysPerMonth: policies.workingDaysPerMonth, monthDays, days: s.noticeShortfallDays });
        const field = { amount: r.amount, shortfallDays: s.noticeShortfallDays, ratePerDay: r.ratePerDay, working: `${terms}: ${r.basisJson.formula}` };
        if (direction === "RECOVERY") notice = field;
        else noticePay = field;
      }
    }
  }

  // 4. Gratuity (statutory figure from the gratuity preview).
  const g = input.gratuity;
  const gratuity: ComputedField = g ? { amount: g.amount, working: `${g.eligible ? "Eligible" : "Not eligible"}: ${g.basis}${g.reason ? ` (${g.reason})` : ""}` } : { amount: null, working: "Gratuity not computed" };

  // 5. Held salaries: listed for release through approval, never released or added here.
  const holds = await tx.salaryHold.findMany({
    where: { companyId, employeeId, status: { in: ["HELD", "RELEASE_PENDING"] } },
    select: { id: true, month: true, reason: true, status: true, payslip: { select: { netPay: true } } },
    orderBy: { month: "asc" },
  });
  const heldRows = holds.map((h) => ({ id: h.id, month: h.month, reason: h.reason, status: h.status, netPay: h.payslip ? Number(h.payslip.netPay) : null }));
  const heldTotal = round2(heldRows.reduce((sum, h) => sum + (h.netPay ?? 0), 0));

  // 6. Outstanding advance dues not scheduled in any payroll (deducted automatically on prepare).
  const dues = await tx.advanceDue.findMany({ where: { employeeId, runId: null, settlementId: null }, select: { amount: true } });
  const advance = dues.reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0) / 100;

  // 7. Assets: unreturned issues and APPROVED recoveries (deducted), pending ones listed.
  const assets = await fnfAssets(tx, companyId, employeeId);

  const cents = (v: number | null) => Math.round((v ?? 0) * 100);
  const proposedNet = (cents(salary.amount) + cents(leave.amount) + cents(noticePay.amount) + cents(gratuity.amount) - cents(notice.amount) - Math.round(advance * 100) - cents(assets.amount)) / 100;

  return {
    lastDay: iso(lastDay),
    wages: wages ? { basic: wages.basic, dearnessAllowance: wages.dearnessAllowance, gross: wages.gross, source: wages.source } : null,
    ...(wageError ? { wageError } : {}),
    fields: { salary, leave, notice, noticePay, gratuity },
    inServiceEncashments: pendingInService.map((e) => ({ id: e.id, days: Number(e.days), amount: Number(e.amount), status: e.status })),
    heldSalaries: {
      rows: heldRows, total: heldTotal,
      working: heldRows.length ? `${heldRows.length} held salary month(s) (INR ${heldTotal.toFixed(2)}) to be released via approval (Salary hold); not included in this settlement` : "No held salary",
    },
    advance: { amount: advance, count: dues.length, working: dues.length ? `${dues.length} unscheduled advance due(s) deducted automatically` : "No outstanding advance" },
    assets,
    proposedNet,
  };
}

/** Fields whose entered figure differs from a computed one and has no reason. */
export function missingOverrideReasons(computed: FnfComputed, entered: Record<OverridableField, number>, reasons: Partial<Record<OverridableField, string>>): OverridableField[] {
  return OVERRIDABLE_FIELDS.filter((field) => {
    const amount = computed.fields[field].amount;
    if (amount == null) return false;
    if (Math.round(entered[field] * 100) === Math.round(amount * 100)) return false;
    return !reasons[field]?.trim();
  });
}

/**
 * Read-only F&F preview: the statutory gratuity preview (unchanged fields) plus
 * the separation terms and the computed figures. Callers check scope first.
 */
export async function fnfPreview(companyId: string, code: string, client: FnfClient = db) {
  const tx = client as Tx;
  const gratuity = await gratuityPreview(companyId, code, tx);
  const employee = await tx.employee.findFirst({ where: { companyId, employeeCode: code, status: "EXITED" }, select: { id: true, dateOfLeaving: true } });
  if (!employee?.dateOfLeaving) throw new ApiError(404, "Select an exited employee with a recorded last working day");
  const separation = await settlementPrefill(tx, companyId, employee.id);
  const computed = await computeFnf(tx, { companyId, employeeId: employee.id, lastDay: employee.dateOfLeaving, separation, gratuity });
  return { ...gratuity, separation, computed };
}
