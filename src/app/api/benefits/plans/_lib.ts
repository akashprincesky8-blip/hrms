/** Shared by the benefit plan routes (not a route file). */
import { z } from "zod";
import type { BenefitPlan } from "@prisma/client";
import { dateOnlySchema } from "@/lib/validation";
import { BENEFIT_KINDS, KIND_LABELS, MAX_DEPENDANTS_LIMIT } from "@/lib/benefits";

const money = (label: string, max = 9_999_999) => z.number({ message: `${label} must be a number` }).min(0, `${label} cannot be negative`).max(max, `${label} is too large`);
const optionalText = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullish();

export const planFields = {
  name: z.string().trim().min(1, "Enter the plan name").max(120),
  kind: z.enum(BENEFIT_KINDS),
  provider: optionalText(120),
  policyNumber: optionalText(80),
  sumInsured: money("Sum insured", 999_999_999_999).nullish(),
  employeeMonthly: money("Employee premium"),
  employerMonthly: money("Employer premium"),
  coverFrom: dateOnlySchema,
  coverTo: dateOnlySchema.nullish(),
  deductViaPayroll: z.boolean(),
  maxDependants: z.number().int().min(0).max(MAX_DEPENDANTS_LIMIT, `At most ${MAX_DEPENDANTS_LIMIT} dependants`),
  notes: optionalText(1000),
};

export const planSchema = z.object({
  ...planFields,
  employerMonthly: planFields.employerMonthly.default(0),
  deductViaPayroll: planFields.deductViaPayroll.default(true),
  maxDependants: planFields.maxDependants.default(0),
});

export const planPatchSchema = z.object({ ...planFields, isActive: z.boolean() }).partial();

const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** API shape of a plan; internal notes are only for plan managers. */
export function serializePlan(plan: BenefitPlan, manage: boolean) {
  return {
    id: plan.id, name: plan.name, kind: plan.kind, kindLabel: KIND_LABELS[plan.kind], provider: plan.provider, policyNumber: plan.policyNumber,
    sumInsured: plan.sumInsured == null ? null : Number(plan.sumInsured),
    employeeMonthly: Number(plan.employeeMonthly), employerMonthly: Number(plan.employerMonthly),
    coverFrom: iso(plan.coverFrom), coverTo: iso(plan.coverTo), deductViaPayroll: plan.deductViaPayroll, maxDependants: plan.maxDependants,
    isActive: plan.isActive, ...(manage ? { notes: plan.notes, createdAt: plan.createdAt, updatedAt: plan.updatedAt } : {}),
  };
}
