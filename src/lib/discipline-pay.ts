import type { DisciplinaryAction, DisciplinaryStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { todayISO } from "./utils";

/**
 * Disciplinary decisions that reach payroll: fines recovered from wages and
 * suspension days (no normal wages; a subsistence allowance instead).
 *
 * When a decision is final (src/lib/disciplinary.ts): an approved
 * DISCIPLINARY_ACTION makes the case DECIDED with `action` and its terms
 * (`fineAmount`, `actionFrom`..`actionTo`). An appeal moves it to APPEALED;
 * deciding the appeal writes the resulting action and terms back onto the case
 * and returns it to DECIDED. So `case.action` always holds the action in
 * force, and an appeal that modifies a fine into something else simply stops
 * being a FINE case. CLOSED is an administrative close of a decided case (the
 * decision stands); WITHDRAWN is only reachable before a decision.
 *
 *   Fines        recovered from DECIDED and CLOSED FINE cases only. An
 *                APPEALED case (appeal pending) is skipped until the appeal is
 *                decided. When an appeal later lowers what is owed, the
 *                excess already recovered is refunded (loadFineRefunds);
 *                FineRecovery.amount > 0 is a recovery, < 0 a refund.
 *   Suspension   DECIDED, CLOSED and APPEALED SUSPENSION cases: a suspension
 *                under appeal is still being served, so its days are handled
 *                the same way until the appeal changes the case.
 *
 * Policy (CompanySettings.disciplinePolicyJson). The defaults are the usual
 * Indian conventions and can be changed by the company:
 *   fineCapPercent          3   total fines in one wage period at most this
 *                               percent of that period's wages (Payment of
 *                               Wages Act s.8(3) convention).
 *   fineMaxMonths           3   a fine is recovered only in the first N
 *                               payroll months from the month it was imposed
 *                               (3 months, about the 90 days of Payment of
 *                               Wages Act s.8(6) convention); anything left
 *                               after that is reported, not recovered. null =
 *                               no limit (company choice). A stored policy
 *                               without the key gets the default 3.
 *   suspensionSubsistence   firstDays 90 at firstPercent 50, later days at
 *                               laterPercent 75 of the per-day wage, counted in
 *                               calendar days from actionFrom across months
 *                               (model standing orders / IESO Act s.10A
 *                               convention).
 *   suspensionCountsAsLop   true: suspended working days are loss of pay
 *                               (no normal wages) and the subsistence
 *                               allowance is paid. false: the company pays
 *                               full wages during suspension, so the days are
 *                               paid normally and no subsistence is added.
 */

type Tx = Prisma.TransactionClient;
type Db = Pick<Tx, "disciplinaryCase">;

/** Default recovery period of a fine, in payroll months (policy fineMaxMonths). */
export const DEFAULT_FINE_MAX_MONTHS = 3;

export const disciplinePolicySchema = z.strictObject({
  fineCapPercent: z.number().min(0).max(100).default(3),
  fineMaxMonths: z.number().int().min(1).max(120).nullable().default(DEFAULT_FINE_MAX_MONTHS),
  suspensionSubsistence: z.strictObject({
    firstDays: z.number().int().min(0).max(3650).default(90),
    firstPercent: z.number().min(0).max(100).default(50),
    laterPercent: z.number().min(0).max(100).default(75),
  }).prefault({}),
  suspensionCountsAsLop: z.boolean().default(true),
});
export type DisciplinePolicy = z.infer<typeof disciplinePolicySchema>;
export const DEFAULT_DISCIPLINE_POLICY: DisciplinePolicy = disciplinePolicySchema.parse({});

/** Policy from the stored JSON; a malformed value falls back to the defaults and says so. */
export function readDisciplinePolicy(raw: unknown): { policy: DisciplinePolicy; source: "settings" | "default" | "default (stored policy invalid)" } {
  if (raw == null) return { policy: DEFAULT_DISCIPLINE_POLICY, source: "default" };
  const parsed = disciplinePolicySchema.safeParse(raw);
  return parsed.success ? { policy: parsed.data, source: "settings" } : { policy: DEFAULT_DISCIPLINE_POLICY, source: "default (stored policy invalid)" };
}

export async function loadDisciplinePolicy(client: Pick<Tx, "companySettings">, companyId: string) {
  const row = await client.companySettings.findUnique({ where: { companyId }, select: { disciplinePolicyJson: true } });
  return readDisciplinePolicy(row?.disciplinePolicyJson);
}

const DAY_MS = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const dateOnly = (d: Date | string) => {
  const v = typeof d === "string" ? new Date(`${d.slice(0, 10)}T00:00:00.000Z`) : d;
  return new Date(Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate()));
};
const paise = (n: number) => Math.round((n + Number.EPSILON) * 100);

/**
 * FineRecovery rows that count as recovered (or refunded): on payslips of
 * COMPLETED / LOCKED runs (except `excludeRunId`, the run being recomputed),
 * or settled in a full and final settlement that was not rejected (rejecting
 * one deletes its rows; the status check is a guard). An exit case is
 * PENDING, APPROVED, CLOSED (paid or recovered) or REJECTED.
 */
export function settledFineRecoveries(excludeRunId?: string): Prisma.FineRecoveryWhereInput {
  return {
    OR: [
      { payslip: { payrollRun: { status: { in: ["COMPLETED", "LOCKED"] }, ...(excludeRunId ? { id: { not: excludeRunId } } : {}) } } },
      { exitCaseId: { not: null }, exitCase: { status: { not: "REJECTED" } } },
    ],
  };
}

// ---------- Suspension ----------

export const SUSPENSION_STATUSES = ["DECIDED", "APPEALED", "CLOSED"] as const satisfies readonly DisciplinaryStatus[];
export const FINE_STATUSES = ["DECIDED", "CLOSED"] as const satisfies readonly DisciplinaryStatus[];

export interface SuspensionDay {
  /** YYYY-MM-DD */
  date: string;
  caseId: string;
  caseNo: string;
  /** 1 on actionFrom, counted in calendar days across months. */
  dayOfSuspension: number;
}

/**
 * Suspension days per employee between `from` and `to` (inclusive, calendar
 * dates). A day covered by two cases is listed once, for the earlier case.
 */
export async function loadSuspensions(db: Db, companyId: string, employeeIds: string[], from: Date | string, to: Date | string): Promise<Map<string, SuspensionDay[]>> {
  const out = new Map<string, SuspensionDay[]>();
  if (!employeeIds.length) return out;
  const first = dateOnly(from), last = dateOnly(to);
  const cases = await db.disciplinaryCase.findMany({
    where: {
      companyId, employeeId: { in: employeeIds }, action: "SUSPENSION", status: { in: [...SUSPENSION_STATUSES] },
      actionFrom: { not: null, lte: last }, actionTo: { not: null, gte: first },
    },
    select: { id: true, caseNo: true, employeeId: true, actionFrom: true, actionTo: true },
    orderBy: [{ actionFrom: "asc" }, { caseNo: "asc" }],
  });
  for (const kase of cases) {
    if (!kase.actionFrom || !kase.actionTo) continue;
    const list = out.get(kase.employeeId) ?? [];
    const seen = new Set(list.map((d) => d.date));
    const startAt = dateOnly(kase.actionFrom);
    const begin = startAt > first ? startAt : first;
    const endAt = dateOnly(kase.actionTo);
    const end = endAt < last ? endAt : last;
    for (let t = begin.getTime(); t <= end.getTime(); t += DAY_MS) {
      const date = iso(new Date(t));
      if (seen.has(date)) continue;
      list.push({ date, caseId: kase.id, caseNo: kase.caseNo, dayOfSuspension: Math.round((t - startAt.getTime()) / DAY_MS) + 1 });
    }
    list.sort((a, b) => a.date.localeCompare(b.date));
    out.set(kase.employeeId, list);
  }
  return out;
}

/** Suspension days of one employee between `from` and `to` (inclusive). For attendance views. */
export async function suspensionDays(db: Db, companyId: string, employeeId: string, from: Date | string, to: Date | string): Promise<SuspensionDay[]> {
  return (await loadSuspensions(db, companyId, [employeeId], from, to)).get(employeeId) ?? [];
}

/** Subsistence percent for the n-th calendar day of a suspension. */
export function subsistencePercent(dayOfSuspension: number, policy: DisciplinePolicy): number {
  const s = policy.suspensionSubsistence;
  return dayOfSuspension <= s.firstDays ? s.firstPercent : s.laterPercent;
}

export interface SubsistenceLine { caseId: string; caseNo: string; days: number; firstRateDays: number; laterRateDays: number; amount: number }

/**
 * Subsistence allowance for suspended payroll days. `dayValue` is the wage of
 * one such day as payroll deducts it (per-day wage times the payroll's day
 * normalisation), so the allowance is exactly firstPercent / laterPercent of
 * the normal wages withheld for those days. One line per case.
 */
export function subsistenceFor(days: SuspensionDay[], dayValue: number, policy: DisciplinePolicy): SubsistenceLine[] {
  const byCase = new Map<string, SubsistenceLine>();
  for (const day of days) {
    const pct = subsistencePercent(day.dayOfSuspension, policy);
    const line = byCase.get(day.caseId) ?? { caseId: day.caseId, caseNo: day.caseNo, days: 0, firstRateDays: 0, laterRateDays: 0, amount: 0 };
    line.days++;
    if (day.dayOfSuspension <= policy.suspensionSubsistence.firstDays) line.firstRateDays++; else line.laterRateDays++;
    line.amount += (dayValue * pct) / 100;
    byCase.set(day.caseId, line);
  }
  return [...byCase.values()].map((line) => ({ ...line, amount: paise(line.amount) / 100 }));
}

// ---------- Fines ----------

export interface FineCase {
  caseId: string;
  caseNo: string;
  employeeId: string;
  fineAmount: number;
  /** Recovered on payslips of COMPLETED / LOCKED runs other than the current one, or in a full and final settlement. */
  recovered: number;
  outstanding: number;
  /** YYYY-MM-DD (company timezone) the fine was imposed: the decision, or the appeal decision that set it. */
  imposedOn: string;
}

/**
 * Decided FINE cases with an outstanding balance, per employee, oldest first.
 * Outstanding = fineAmount − recoveries on payslips of COMPLETED / LOCKED runs
 * (the current run's own rows are excluded: they are being recomputed) and in
 * full and final settlements not rejected (settledFineRecoveries).
 * Fines imposed after `lastDay` wait for a later month.
 */
export async function loadFineCases(db: Db, companyId: string, employeeIds: string[], input: { lastDay: Date; timezone?: string; excludeRunId?: string }): Promise<Map<string, FineCase[]>> {
  const out = new Map<string, FineCase[]>();
  if (!employeeIds.length) return out;
  const cases = await db.disciplinaryCase.findMany({
    where: { companyId, employeeId: { in: employeeIds }, action: "FINE", status: { in: [...FINE_STATUSES] }, fineAmount: { gt: 0 } },
    select: {
      id: true, caseNo: true, employeeId: true, fineAmount: true, decidedAt: true, status: true,
      appeals: { select: { status: true, newAction: true, decidedOn: true } },
      fineRecoveries: { where: settledFineRecoveries(input.excludeRunId), select: { amount: true } },
    },
    orderBy: [{ decidedAt: "asc" }, { caseNo: "asc" }],
  });
  const lastDay = iso(input.lastDay);
  for (const kase of cases) {
    // Defensive: a pending appeal row means the decision is not final.
    if (kase.appeals.some((a) => a.status === "PENDING")) continue;
    const imposedOn = imposedDate(kase, input.timezone);
    if (!imposedOn || imposedOn > lastDay) continue;
    const fineAmount = Number(kase.fineAmount);
    const recovered = paise(kase.fineRecoveries.reduce((s, r) => s + Number(r.amount), 0)) / 100;
    const outstanding = Math.max(0, paise(fineAmount) - paise(recovered)) / 100;
    if (outstanding <= 0) continue;
    const list = out.get(kase.employeeId) ?? [];
    list.push({ caseId: kase.id, caseNo: kase.caseNo, employeeId: kase.employeeId, fineAmount, recovered, outstanding, imposedOn });
    out.set(kase.employeeId, list);
  }
  return out;
}

function imposedDate(kase: { decidedAt: Date | null; appeals: { status: string; newAction: DisciplinaryAction | null; decidedOn: Date | null }[] }, timezone?: string): string | null {
  // An appeal that MODIFIED the action to this fine imposed it on its decision day.
  const modified = kase.appeals.filter((a) => a.status === "MODIFIED" && a.newAction === "FINE" && a.decidedOn).map((a) => iso(a.decidedOn!)).sort().pop();
  if (modified) return modified;
  return kase.decidedAt ? todayISO(kase.decidedAt, timezone) : null;
}

export interface FineRefund { caseId: string; caseNo: string; employeeId: string; employeeCode: string; owed: number; netRecovered: number; amount: number }

/**
 * Fines to pay back after an appeal. For each case with settled FineRecovery
 * rows (COMPLETED / LOCKED runs other than the current one, or a full and
 * final settlement not rejected: settledFineRecoveries), the amount still owed
 * is fineAmount while the case is a FINE, else 0 (appeal UPHELD -> NONE, or
 * MODIFIED to another action). When the net recovered (recoveries minus
 * earlier refunds, which are stored as negative rows) is more than that, the
 * excess is refunded. Cases under a pending appeal wait for its decision.
 */
export async function loadFineRefunds(db: Db, companyId: string, input: { excludeRunId?: string } = {}): Promise<FineRefund[]> {
  const settled = settledFineRecoveries(input.excludeRunId);
  const cases = await db.disciplinaryCase.findMany({
    where: { companyId, status: { not: "APPEALED" }, fineRecoveries: { some: settled } },
    select: {
      id: true, caseNo: true, employeeId: true, action: true, status: true, fineAmount: true,
      employee: { select: { employeeCode: true } },
      appeals: { where: { status: "PENDING" }, select: { id: true } },
      fineRecoveries: { where: settled, select: { amount: true } },
    },
    orderBy: { caseNo: "asc" },
  });
  const out: FineRefund[] = [];
  for (const kase of cases) {
    if (kase.appeals.length) continue;
    const isFine = kase.action === "FINE" && (FINE_STATUSES as readonly string[]).includes(kase.status);
    const owed = isFine ? paise(Number(kase.fineAmount ?? 0)) : 0;
    const net = kase.fineRecoveries.reduce((sum, row) => sum + paise(Number(row.amount)), 0);
    if (net <= owed) continue;
    out.push({ caseId: kase.id, caseNo: kase.caseNo, employeeId: kase.employeeId, employeeCode: kase.employee.employeeCode, owed: owed / 100, netRecovered: net / 100, amount: (net - owed) / 100 });
  }
  return out;
}

const monthIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;

export interface FineAllocation {
  recoveries: { caseId: string; caseNo: string; amount: number; outstandingAfter: number }[];
  warnings: string[];
  /** paise of the cap left unused */
  capPaise: number;
}

/**
 * This month's fine instalments: oldest case first, each as much as fits in
 * what is left of the cap (fineCapPercent of `wages`) and of `headroomPaise`
 * (pay still available after earlier deductions). A case past fineMaxMonths is
 * not recovered and reported instead.
 */
export function allocateFines(cases: FineCase[], input: { month: string; wages: number; headroomPaise: number; policy: DisciplinePolicy }): FineAllocation {
  let capPaise = Math.floor((Math.max(0, input.wages) * input.policy.fineCapPercent) + Number.EPSILON); // wages × pct / 100, in paise
  let headroom = Math.max(0, input.headroomPaise);
  const recoveries: FineAllocation["recoveries"] = [];
  const warnings: string[] = [];
  for (const kase of cases) {
    const due = paise(kase.outstanding);
    if (due <= 0) continue;
    if (input.policy.fineMaxMonths != null && monthIndex(input.month) - monthIndex(kase.imposedOn.slice(0, 7)) >= input.policy.fineMaxMonths) {
      warnings.push(`Fine of case ${kase.caseNo}: ${(due / 100).toFixed(2)} outstanding is not recovered; the recovery period of ${input.policy.fineMaxMonths} month(s) from ${kase.imposedOn} has ended`);
      continue;
    }
    const take = Math.min(due, capPaise, headroom);
    if (take <= 0) {
      warnings.push(`Fine of case ${kase.caseNo}: ${(due / 100).toFixed(2)} outstanding; nothing recovered this month (${capPaise <= 0 ? `the ${input.policy.fineCapPercent}% fine cap is used up` : "no pay left after other deductions"})`);
      continue;
    }
    capPaise -= take; headroom -= take;
    recoveries.push({ caseId: kase.caseId, caseNo: kase.caseNo, amount: take / 100, outstandingAfter: (due - take) / 100 });
  }
  return { recoveries, warnings, capPaise };
}

/**
 * Warning for a fine at decision time (null when none): the fine is more than
 * the policy cap (fineCapPercent) of the employee's monthly wages, so payroll
 * can recover only that much a month; and, with a recovery period
 * (fineMaxMonths), when even the cap over the whole period cannot recover it.
 * `monthlyWages` is the employee's contracted monthly gross wages. The
 * disciplinary decision route shows it to the decider; the decision stands.
 */
export function fineDecisionWarning(input: { fineAmount: number; monthlyWages: number; policy: DisciplinePolicy }): string | null {
  const fine = paise(Math.max(0, input.fineAmount));
  if (fine <= 0) return null;
  const pct = input.policy.fineCapPercent;
  const capPaise = Math.floor(Math.max(0, input.monthlyWages) * pct + Number.EPSILON);
  if (fine <= capPaise) return null;
  const monthly = (capPaise / 100).toFixed(2);
  const months = input.policy.fineMaxMonths;
  const base = `The fine of ${(fine / 100).toFixed(2)} is more than ${pct}% of the monthly wages of ${input.monthlyWages.toFixed(2)} (${monthly} a month), so payroll recovers it in instalments of at most ${monthly}`;
  if (months == null) return `${base}.`;
  if (capPaise * months >= fine) return `${base} over ${Math.ceil(fine / Math.max(1, capPaise))} month(s).`;
  return `${base}; within the ${months}-month recovery period at most ${((capPaise * months) / 100).toFixed(2)} can be recovered and the rest will not be.`;
}

/**
 * The fineDecisionWarning check worded for the approvers of the proposed fine
 * (the DISCIPLINARY_ACTION inbox, which managers see): no wage figures, only
 * that the fine is above the policy cap and how payroll will recover it.
 * Null when the fine fits in one month's cap.
 */
export function fineApprovalNotice(input: { fineAmount: number; monthlyWages: number; policy: DisciplinePolicy }): string | null {
  const fine = paise(Math.max(0, input.fineAmount));
  if (fine <= 0) return null;
  const pct = input.policy.fineCapPercent;
  const capPaise = Math.floor(Math.max(0, input.monthlyWages) * pct + Number.EPSILON);
  if (fine <= capPaise) return null;
  const months = input.policy.fineMaxMonths;
  const base = `The fine is more than the ${pct}% monthly fine cap of the employee's wages, so payroll recovers it in instalments`;
  if (months == null) return `${base} over more than one month.`;
  if (capPaise * months >= fine) return `${base} within the ${months}-month recovery period.`;
  return `${base} and cannot recover all of it within the ${months}-month recovery period; the rest will not be recovered.`;
}
