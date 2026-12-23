import { z } from "zod";
import type { AppraisalCycle, Goal } from "@prisma/client";
import { dateOnlySchema } from "@/lib/validation";
import { SCORE_MAX, SCORE_MIN, activeComponents, componentLabel, readSlabs, readWeightage, slabsProblem, weightageProblem } from "@/lib/performance";
import { isoDay } from "@/lib/salary";
import { num } from "@/lib/handlers/appraisal";

/** Shared request schemas and serialisers for the performance APIs (not a route: `_lib` is private). */

export const ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] as const;

export const weightageSchema = z.record(z.string(), z.number().finite()).superRefine((value, ctx) => {
  const problem = weightageProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

export const slabsSchema = z.array(z.object({
  min: z.number().finite(),
  max: z.number().finite(),
  label: z.string().trim().min(1).max(60),
  rating: z.number().finite().nullable().optional(),
  incrementPercent: z.number().finite(),
})).superRefine((value, ctx) => {
  const problem = slabsProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

export const scoreSchema = z.number().finite().min(SCORE_MIN, `Scores are from ${SCORE_MIN} to ${SCORE_MAX}`).max(SCORE_MAX, `Scores are from ${SCORE_MIN} to ${SCORE_MAX}`)
  .refine((value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6, "Scores can have at most two decimals");

export const optionalDate = dateOnlySchema.nullable().optional();

/** Create / edit body for a cycle. */
export const cycleBody = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(80),
  periodFrom: dateOnlySchema,
  periodTo: dateOnlySchema,
  selfReviewDue: optionalDate,
  managerReviewDue: optionalDate,
  weightage: weightageSchema,
  slabs: slabsSchema,
});

/** Cycle as shown to people who may not see increment percentages. */
export function cycleView(cycle: AppraisalCycle, options: { showIncrements: boolean }) {
  const weightage = readWeightage(cycle.weightageJson);
  return {
    id: cycle.id, name: cycle.name, status: cycle.status,
    periodFrom: isoDay(cycle.periodFrom), periodTo: isoDay(cycle.periodTo),
    selfReviewDue: cycle.selfReviewDue ? isoDay(cycle.selfReviewDue) : null,
    managerReviewDue: cycle.managerReviewDue ? isoDay(cycle.managerReviewDue) : null,
    weightage: activeComponents(weightage).map((key) => ({ key, label: componentLabel(key), weight: weightage[key] })),
    slabs: readSlabs(cycle.slabsJson).map((slab) => ({ min: slab.min, max: slab.max, label: slab.label, rating: slab.rating, ...(options.showIncrements ? { incrementPercent: slab.incrementPercent } : {}) })),
    createdAt: cycle.createdAt, updatedAt: cycle.updatedAt,
  };
}

export function goalView(goal: Goal, options: { showManager: boolean; showSelf?: boolean }) {
  return {
    id: goal.id, title: goal.title, kra: goal.kra, target: goal.target, weightage: goal.weightage,
    dueDate: goal.dueDate ? isoDay(goal.dueDate) : null, status: goal.status,
    selfScore: options.showSelf === false ? null : num(goal.selfScore),
    managerScore: options.showManager ? num(goal.managerScore) : null,
  };
}

export const employeeName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`.trim();
