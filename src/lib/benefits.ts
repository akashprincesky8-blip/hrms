import type { BenefitKind, EnrolmentStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { dateOnlySchema } from "./validation";

/**
 * Insurance and other benefit plans.
 *
 *   BenefitPlan       company plan (group health, term, accident...) with the
 *                     monthly employee premium (deducted via payroll when
 *                     `deductViaPayroll`) and the employer's share.
 *   BenefitEnrolment  one employee in one plan: PENDING -> BENEFIT_ENROLMENT
 *                     approval -> ACTIVE (or REJECTED / CANCELLED); HR may
 *                     END an active enrolment on a date. Premiums are
 *                     snapshotted from the plan when the enrolment is made, so
 *                     a later plan edit never changes what an employee pays.
 *
 * A database partial unique index allows one PENDING/ACTIVE enrolment per
 * plan and employee (`BenefitEnrolment_one_live`).
 */

type Tx = Prisma.TransactionClient;

export const BENEFIT_ENTITY = "BenefitEnrolment";
export const BENEFITS_LINK = "/benefits";

export const BENEFIT_KINDS = ["GROUP_HEALTH", "GROUP_TERM", "PERSONAL_ACCIDENT", "SUPERANNUATION", "OTHER"] as const satisfies readonly BenefitKind[];
export const KIND_LABELS: Record<BenefitKind, string> = {
  GROUP_HEALTH: "Group health insurance",
  GROUP_TERM: "Group term life",
  PERSONAL_ACCIDENT: "Personal accident",
  SUPERANNUATION: "Superannuation",
  OTHER: "Other benefit",
};
export const ENROLMENT_STATUSES = ["PENDING", "ACTIVE", "REJECTED", "ENDED", "CANCELLED"] as const satisfies readonly EnrolmentStatus[];
/** Statuses whose days count for payroll deductions (ENDED counts up to `endsOn`). */
export const BILLABLE_STATUSES = ["ACTIVE", "ENDED"] as const satisfies readonly EnrolmentStatus[];

export const MAX_DEPENDANTS_LIMIT = 20;
export const DEPENDANT_RELATIONS = ["SPOUSE", "CHILD", "FATHER", "MOTHER", "FATHER_IN_LAW", "MOTHER_IN_LAW", "SIBLING", "OTHER"] as const;

export const dependantSchema = z.object({
  name: z.string().trim().min(1, "Enter each dependant's name").max(120),
  relation: z.enum(DEPENDANT_RELATIONS),
  dateOfBirth: dateOnlySchema.nullish(),
});
export type Dependant = z.infer<typeof dependantSchema>;

export function readDependants(json: Prisma.JsonValue | null | undefined): Dependant[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((item) => {
    const parsed = dependantSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

const DAY_MS = 86_400_000;

/** UTC-midnight calendar day of a date (drops any time part). */
export function calendarDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Inclusive calendar days from `from` to `to` (0 when `to` is before `from`). */
export function inclusiveDays(from: Date, to: Date): number {
  const days = Math.round((calendarDay(to).getTime() - calendarDay(from).getTime()) / DAY_MS) + 1;
  return days > 0 ? days : 0;
}

export const roundPaise = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Calendar days in [monthStart, monthEnd] during which an enrolment is
 * covered: its own dates intersected with the plan's cover period.
 */
export function coveredDays(
  period: { monthStart: Date; monthEnd: Date },
  enrolment: { startsOn: Date; endsOn: Date | null },
  plan: { coverFrom: Date; coverTo: Date | null },
): number {
  const starts = [period.monthStart, enrolment.startsOn, plan.coverFrom].map((d) => calendarDay(d).getTime());
  const ends = [period.monthEnd, enrolment.endsOn, plan.coverTo].filter((d): d is Date => !!d).map((d) => calendarDay(d).getTime());
  return inclusiveDays(new Date(Math.max(...starts)), new Date(Math.min(...ends)));
}

/** Monthly premium prorated to the covered days of the period (rounded to paise). */
export function proratedPremium(monthly: number, covered: number, daysInPeriod: number): number {
  if (covered <= 0 || daysInPeriod <= 0 || monthly <= 0) return 0;
  if (covered >= daysInPeriod) return roundPaise(monthly);
  return roundPaise((monthly * covered) / daysInPeriod);
}

/** Stable payslip line code for a plan. cuid ids share their leading (timestamp) characters, so the tail is used. */
export function benefitCode(planId: string): string {
  return `BEN_${planId.replace(/[^A-Za-z0-9]/g, "").slice(-8).toUpperCase()}`;
}

export interface BenefitDeduction { code: string; name: string; amount: number; employerAmount: number; enrolmentId: string }

/**
 * Benefit premiums payroll deducts for a month, per employee id.
 *
 * Every ACTIVE enrolment (and an ENDED one, up to its end date) overlapping
 * [monthStart, monthEnd] on a plan with `deductViaPayroll`, prorated by the
 * calendar days covered in the period (enrolment dates intersected with the
 * plan's cover and the employee's leaving date). `amount` is the employee's premium, `employerAmount` the
 * employer's share (for cost reporting, not deducted). Lines of one plan are
 * merged (an employee re-enrolled in the same month).
 *
 * Called by the payroll engine inside its transaction; keep the signature.
 */
export async function benefitDeductions(tx: Tx, companyId: string, monthStart: Date, monthEnd: Date): Promise<Map<string, BenefitDeduction[]>> {
  const from = calendarDay(monthStart);
  const to = calendarDay(monthEnd);
  const daysInPeriod = inclusiveDays(from, to);
  const result = new Map<string, BenefitDeduction[]>();
  if (daysInPeriod <= 0) return result;

  const enrolments = await tx.benefitEnrolment.findMany({
    where: {
      companyId,
      status: { in: [...BILLABLE_STATUSES] },
      startsOn: { lte: to },
      OR: [{ endsOn: null }, { endsOn: { gte: from } }],
      plan: { companyId, deductViaPayroll: true, coverFrom: { lte: to }, OR: [{ coverTo: null }, { coverTo: { gte: from } }] },
    },
    select: {
      id: true, employeeId: true, startsOn: true, endsOn: true, employeeMonthly: true, employerMonthly: true,
      plan: { select: { id: true, name: true, coverFrom: true, coverTo: true } },
      employee: { select: { dateOfLeaving: true } },
    },
    orderBy: [{ employeeId: "asc" }, { startsOn: "asc" }],
  });

  for (const enrolment of enrolments) {
    // Cover never runs past the employee's last day.
    const leaving = enrolment.employee.dateOfLeaving;
    const endsOn = leaving && (!enrolment.endsOn || leaving < enrolment.endsOn) ? leaving : enrolment.endsOn;
    const covered = coveredDays({ monthStart: from, monthEnd: to }, { startsOn: enrolment.startsOn, endsOn }, enrolment.plan);
    if (covered <= 0) continue;
    const amount = proratedPremium(Number(enrolment.employeeMonthly), covered, daysInPeriod);
    const employerAmount = proratedPremium(Number(enrolment.employerMonthly), covered, daysInPeriod);
    if (amount <= 0 && employerAmount <= 0) continue;
    const code = benefitCode(enrolment.plan.id);
    const lines = result.get(enrolment.employeeId) ?? [];
    const same = lines.find((line) => line.code === code);
    if (same) {
      same.amount = roundPaise(same.amount + amount);
      same.employerAmount = roundPaise(same.employerAmount + employerAmount);
      same.enrolmentId = enrolment.id;
    } else {
      lines.push({ code, name: enrolment.plan.name, amount, employerAmount, enrolmentId: enrolment.id });
    }
    result.set(enrolment.employeeId, lines);
  }
  return result;
}
