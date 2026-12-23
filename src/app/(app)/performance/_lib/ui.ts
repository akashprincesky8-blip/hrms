/** Shared labels and tones for the performance pages (`_lib` is not a route). */

export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export const APPRAISAL_TONE: Record<string, Tone> = {
  GOAL_SETTING: "slate", GOALS_SUBMITTED: "amber", GOALS_APPROVED: "blue", SELF_SUBMITTED: "amber",
  CALIBRATION: "brand", PENDING_APPROVAL: "amber", APPROVED: "green",
};

export const CYCLE_LABEL: Record<string, string> = { DRAFT: "Draft", OPEN: "Goal setting", REVIEW: "Reviews", CALIBRATION: "Calibration", CLOSED: "Closed" };
export const CYCLE_TONE: Record<string, Tone> = { DRAFT: "slate", OPEN: "blue", REVIEW: "amber", CALIBRATION: "brand", CLOSED: "green" };

/** The next phase move HR can make from a cycle status. */
export const NEXT_PHASE: Record<string, { action: string; label: string; hint: string } | undefined> = {
  DRAFT: { action: "open", label: "Open for goal setting", hint: "Employees and managers can set goals" },
  OPEN: { action: "start-review", label: "Start reviews", hint: "Self and manager reviews open; weightage and slabs lock" },
  REVIEW: { action: "start-calibration", label: "Start calibration", hint: "HR calibrates reviewed appraisals and sends them for approval" },
  CALIBRATION: { action: "close", label: "Close cycle", hint: "No further changes; appraisals waiting for approval must be decided first" },
};

export interface WeightRow { key: string; label: string; weight: number }
export interface SlabRow { min: number; max: number; label: string; rating: number; incrementPercent?: number }
