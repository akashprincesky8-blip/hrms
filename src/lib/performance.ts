/**
 * Performance appraisal rules (pure: no database).
 *
 * SCALE. Every score in a cycle is on one fixed 0-100 scale: goal scores,
 * component scores, the weighted total and the slab bounds. A company that
 * thinks in 1-5 ratings expresses that through its slabs: each slab carries
 * a `rating` (for example 5 = "Outstanding" for 90-100), and the rating of
 * the slab the score falls in is what is stored as the appraisal's self /
 * manager / final rating. Nothing here assumes a particular set of slabs,
 * weights or increment percentages: HR configures them per cycle.
 *
 * WEIGHTAGE (AppraisalCycle.weightageJson), e.g. { goals: 60, competencies: 30, attendance: 10 }
 *   - keys are lowercase identifiers (a-z, 0-9, _), at most MAX_COMPONENTS;
 *   - "goals" is computed: the goal scores weighted by each goal's weightage
 *     (goal weightages within one appraisal total 100);
 *   - every other key ("competencies", "attendance", "training" or a custom
 *     key such as "safety") is a score the reviewer enters, which HR may
 *     adjust at calibration;
 *   - weights are non-negative with at most two decimals, at least one is
 *     positive, and they total exactly 100. A zero-weight key is ignored.
 *
 * SLABS (AppraisalCycle.slabsJson), e.g.
 *   [{ min: 0, max: 50, label: "Needs improvement", rating: 1, incrementPercent: 0 }, ...]
 *   - sorted by score, the first starts at 0 and the last ends at 100;
 *   - contiguous and non-overlapping: each slab starts exactly where the
 *     previous one ends, and covers min <= score < max (the top slab
 *     includes 100);
 *   - `rating` is optional (default: position, 1 = lowest) and must rise
 *     with the score; `incrementPercent` (>= 0) is the recommended increment
 *     for that slab, and HR may override it per employee with a reason.
 */

export const SCORE_MIN = 0;
export const SCORE_MAX = 100;
export const MAX_COMPONENTS = 10;
export const MAX_SLABS = 12;
export const MAX_GOALS = 20;
export const MAX_INCREMENT_PERCENT = 1000;

export const GOALS_KEY = "goals";
/** Built-in components with a fixed label; any other lowercase key is a custom, manually scored component. */
export const KNOWN_COMPONENTS: Readonly<Record<string, string>> = {
  goals: "Goals",
  competencies: "Competencies",
  attendance: "Attendance",
  training: "Training",
};

export type Weightage = Record<string, number>;
export interface Slab { min: number; max: number; label: string; rating: number; incrementPercent: number }

const KEY_RE = /^[a-z][a-z0-9_]{0,29}$/;
const cents = (value: number) => Math.round(value * 100);
const twoDecimals = (value: number) => Math.abs(cents(value) - value * 100) < 1e-6;
export const round2 = (value: number) => Math.round(value * 100) / 100;
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function componentLabel(key: string): string {
  return KNOWN_COMPONENTS[key] ?? key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Why a weightage object is not usable, or null. */
export function weightageProblem(input: unknown): string | null {
  if (!isRecord(input)) return "Weightage must be an object of component: weight";
  const entries = Object.entries(input);
  if (!entries.length) return "Add at least one weightage component";
  if (entries.length > MAX_COMPONENTS) return `At most ${MAX_COMPONENTS} weightage components`;
  for (const [key, weight] of entries) {
    if (!KEY_RE.test(key)) return `"${key}" is not a valid component key (lowercase letters, digits and _, starting with a letter)`;
    if (!isNum(weight)) return `Weight for ${componentLabel(key)} must be a number`;
    if (weight < 0) return `Weight for ${componentLabel(key)} cannot be negative`;
    if (!twoDecimals(weight)) return `Weight for ${componentLabel(key)} can have at most two decimals`;
  }
  const total = entries.reduce((sum, [, weight]) => sum + cents(weight as number), 0);
  if (total !== 10000) return `Weightage must total 100 (now ${total / 100})`;
  return null;
}

/** Stored weightage (validated on save); unusable entries are dropped. */
export function readWeightage(json: unknown): Weightage {
  if (!isRecord(json)) return {};
  const out: Weightage = {};
  for (const [key, weight] of Object.entries(json)) if (KEY_RE.test(key) && isNum(weight) && weight >= 0) out[key] = weight;
  return out;
}

/** Components with a positive weight, in stored order. */
export function activeComponents(weightage: Weightage): string[] {
  return Object.keys(weightage).filter((key) => weightage[key] > 0);
}

/** Components the reviewer scores by hand (every active key except goals). */
export function manualComponents(weightage: Weightage): string[] {
  return activeComponents(weightage).filter((key) => key !== GOALS_KEY);
}

interface RawSlab { min?: unknown; max?: unknown; label?: unknown; rating?: unknown; incrementPercent?: unknown }

/** Why a slab list is not usable, or null. */
export function slabsProblem(input: unknown): string | null {
  if (!Array.isArray(input) || !input.length) return "Add at least one rating slab";
  if (input.length > MAX_SLABS) return `At most ${MAX_SLABS} rating slabs`;
  const slabs = input as RawSlab[];
  const labels = new Set<string>();
  for (const [index, slab] of slabs.entries()) {
    const name = `Slab ${index + 1}`;
    if (!isRecord(slab)) return `${name} is not valid`;
    if (typeof slab.label !== "string" || !slab.label.trim()) return `${name} needs a label`;
    if (slab.label.trim().length > 60) return `${name}: label is too long`;
    const label = slab.label.trim().toLowerCase();
    if (labels.has(label)) return `Two slabs are labelled "${slab.label.trim()}"`;
    labels.add(label);
    if (!isNum(slab.min) || !isNum(slab.max)) return `${name}: min and max must be numbers`;
    if (!twoDecimals(slab.min) || !twoDecimals(slab.max)) return `${name}: min and max can have at most two decimals`;
    if (slab.min < SCORE_MIN || slab.max > SCORE_MAX) return `${name}: bounds must be within ${SCORE_MIN}-${SCORE_MAX}`;
    if (!(slab.min < slab.max)) return `${name}: min must be below max`;
    if (!isNum(slab.incrementPercent)) return `${name}: increment percent must be a number`;
    if (slab.incrementPercent < 0 || slab.incrementPercent > MAX_INCREMENT_PERCENT) return `${name}: increment percent must be between 0 and ${MAX_INCREMENT_PERCENT}`;
    if (!twoDecimals(slab.incrementPercent)) return `${name}: increment percent can have at most two decimals`;
    if (slab.rating !== undefined && slab.rating !== null && (!isNum(slab.rating) || slab.rating < 0 || slab.rating >= 100 || !twoDecimals(slab.rating))) return `${name}: rating must be a number from 0 to 99.99`;
  }
  const sorted = [...slabs].sort((a, b) => (a.min as number) - (b.min as number));
  if (sorted[0].min !== SCORE_MIN) return `The lowest slab must start at ${SCORE_MIN}`;
  if (sorted[sorted.length - 1].max !== SCORE_MAX) return `The highest slab must end at ${SCORE_MAX}`;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1].max as number;
    const min = sorted[i].min as number;
    if (min < prev) return `Slabs "${String(sorted[i - 1].label).trim()}" and "${String(sorted[i].label).trim()}" overlap`;
    if (min > prev) return `There is a gap between ${prev} and ${min}: each slab must start where the previous one ends`;
  }
  const ratings = readSlabs(slabs).map((slab) => slab.rating);
  for (let i = 1; i < ratings.length; i++) if (!(ratings[i] > ratings[i - 1])) return "Ratings must rise from the lowest slab to the highest";
  return null;
}

/** Stored slabs, sorted, with default ratings filled in (1 = lowest). Assumes they passed slabsProblem on save. */
export function readSlabs(json: unknown): Slab[] {
  if (!Array.isArray(json)) return [];
  return (json as RawSlab[])
    .filter((slab) => isRecord(slab) && isNum(slab.min) && isNum(slab.max))
    .sort((a, b) => (a.min as number) - (b.min as number))
    .map((slab, index) => ({
      min: slab.min as number,
      max: slab.max as number,
      label: typeof slab.label === "string" ? slab.label.trim() : `Slab ${index + 1}`,
      rating: isNum(slab.rating) ? slab.rating : index + 1,
      incrementPercent: isNum(slab.incrementPercent) ? slab.incrementPercent : 0,
    }));
}

/** The slab a 0-100 score falls in: min <= score < max, the top slab including its max. */
export function slabFor<S extends Pick<Slab, "min" | "max">>(score: number | null | undefined, slabs: S[]): S | null {
  if (!isNum(score)) return null;
  const sorted = [...slabs].sort((a, b) => a.min - b.min);
  for (const [index, slab] of sorted.entries()) {
    const last = index === sorted.length - 1;
    if (score >= slab.min && (score < slab.max || (last && score <= slab.max))) return slab;
  }
  return null;
}

export function scoreProblem(score: unknown, what = "Score"): string | null {
  if (!isNum(score)) return `${what} must be a number`;
  if (score < SCORE_MIN || score > SCORE_MAX) return `${what} must be between ${SCORE_MIN} and ${SCORE_MAX}`;
  if (!twoDecimals(score)) return `${what} can have at most two decimals`;
  return null;
}

/** Why a goal sheet cannot be submitted or approved, or null. Goal weightages are whole percents totalling 100. */
export function goalSheetProblem(goals: { title?: string; weightage: number }[]): string | null {
  if (!goals.length) return "Add at least one goal";
  if (goals.length > MAX_GOALS) return `At most ${MAX_GOALS} goals`;
  for (const goal of goals) {
    if (!Number.isInteger(goal.weightage) || goal.weightage < 1 || goal.weightage > 100) return `Goal "${goal.title ?? ""}" needs a whole-number weightage from 1 to 100`;
  }
  const total = goals.reduce((sum, goal) => sum + goal.weightage, 0);
  if (total !== 100) return `Goal weightages must total 100 (now ${total})`;
  return null;
}

export interface ScoreGoal { id?: string; title?: string; weightage: number; score: number | null | undefined }
export interface ScoreInput {
  weightage: Weightage;
  goals: ScoreGoal[];
  /** Scores for the manual components (competencies, attendance, training, custom keys). */
  components: Record<string, number | null | undefined>;
}
export interface ScorePart { key: string; label: string; weight: number; score: number | null; contribution: number | null }
export interface ScoreResult {
  /** Weighted 0-100 score, or null while anything weighted is unscored. */
  score: number | null;
  complete: boolean;
  /** Labels of what still needs a score. */
  missing: string[];
  parts: ScorePart[];
  /** The goals component on its own (0-100), or null. */
  goalScore: number | null;
  goals: { id?: string; title?: string; weightage: number; score: number | null; contribution: number | null }[];
  /** Human-readable working, one line per part plus the total. */
  working: string[];
}

/**
 * Weighted score with its working.
 *   goals component  = sum(goal score x goal weightage) / 100
 *   total            = sum(component score x component weight) / 100
 * Every positive-weight component must be scored (and the goal sheet must
 * total 100) for the score to be complete; otherwise `score` is null and
 * `missing` says what is outstanding. Scores outside 0-100 throw.
 */
export function computeScore(input: ScoreInput): ScoreResult {
  const missing: string[] = [];
  const parts: ScorePart[] = [];
  const working: string[] = [];
  const check = (score: number | null | undefined, what: string) => {
    if (score == null) return null;
    const problem = scoreProblem(score, what);
    if (problem) throw new RangeError(problem);
    return score;
  };

  const goalRows = input.goals.map((goal) => {
    const score = check(goal.score, `Score for goal "${goal.title ?? ""}"`);
    return { id: goal.id, title: goal.title, weightage: goal.weightage, score, contribution: score == null ? null : round2((score * goal.weightage) / 100) };
  });
  let goalScore: number | null = null;
  if (goalRows.length) {
    const sheet = goalSheetProblem(goalRows);
    const unscored = goalRows.filter((goal) => goal.score == null);
    if (!sheet && !unscored.length) goalScore = round2(goalRows.reduce((sum, goal) => sum + (goal.score as number) * goal.weightage, 0) / 100);
  }

  let total = 0;
  for (const key of activeComponents(input.weightage)) {
    const weight = input.weightage[key];
    const label = componentLabel(key);
    let score: number | null;
    if (key === GOALS_KEY) {
      score = goalScore;
      if (score == null) {
        const sheet = goalSheetProblem(goalRows);
        if (sheet) missing.push(`${label}: ${sheet}`);
        else for (const goal of goalRows.filter((g) => g.score == null)) missing.push(`Goal: ${goal.title || "untitled"}`);
      }
    } else {
      score = check(input.components[key], `${label} score`);
      if (score == null) missing.push(label);
    }
    const contribution = score == null ? null : (score * weight) / 100;
    if (contribution != null) total += contribution;
    parts.push({ key, label, weight, score, contribution: contribution == null ? null : round2(contribution) });
    working.push(score == null ? `${label}: not scored yet (weight ${weight}%)` : `${label}: ${score} x ${weight}% = ${round2(contribution!)}`);
  }
  const complete = missing.length === 0;
  const score = complete ? round2(total) : null;
  working.push(complete ? `Total: ${score}` : `Total: incomplete (${missing.length} outstanding)`);
  return { score, complete, missing, parts, goalScore, goals: goalRows, working };
}

/** How many scores fall in each slab, plus the unscored. */
export function scoreDistribution(scores: (number | null | undefined)[], slabs: Slab[]) {
  const rows = slabs.map((slab) => ({ label: slab.label, rating: slab.rating, min: slab.min, max: slab.max, count: 0 }));
  let unscored = 0;
  for (const score of scores) {
    const slab = slabFor(score, slabs);
    if (!slab) { unscored++; continue; }
    rows[slabs.indexOf(slab)].count++;
  }
  return { slabs: rows, unscored, scored: scores.length - unscored };
}

// ---------- Cycle and appraisal phases ----------

export const CYCLE_STATUSES = ["DRAFT", "OPEN", "REVIEW", "CALIBRATION", "CLOSED"] as const;
export type CycleStatusValue = (typeof CYCLE_STATUSES)[number];
export const CYCLE_LABELS: Record<CycleStatusValue, string> = {
  DRAFT: "Draft", OPEN: "Goal setting", REVIEW: "Reviews", CALIBRATION: "Calibration", CLOSED: "Closed",
};
/** Forward-only phase moves: action -> [from, to]. */
export const CYCLE_ACTIONS = {
  open: ["DRAFT", "OPEN"],
  "start-review": ["OPEN", "REVIEW"],
  "start-calibration": ["REVIEW", "CALIBRATION"],
  close: ["CALIBRATION", "CLOSED"],
} as const satisfies Record<string, readonly [CycleStatusValue, CycleStatusValue]>;
export type CycleAction = keyof typeof CYCLE_ACTIONS;

/** Weightage and slabs freeze once reviews start: scores already given must keep their meaning. */
export function cycleConfigLocked(status: string): boolean {
  return status !== "DRAFT" && status !== "OPEN";
}

/**
 * Appraisal flow:
 *   GOAL_SETTING -> GOALS_SUBMITTED -> GOALS_APPROVED   (goal sheet; the reviewer may also approve a sheet they wrote, or return it)
 *   -> SELF_SUBMITTED   (employee's self review; cycle in REVIEW)
 *   -> CALIBRATION      (manager review done; also where a rejected approval returns)
 *   -> PENDING_APPROVAL (HR submitted the calibrated result: APPRAISAL approval)
 *   -> APPROVED         (final; the recommended increment is proposed)
 */
export const APPRAISAL_STATUSES = ["GOAL_SETTING", "GOALS_SUBMITTED", "GOALS_APPROVED", "SELF_SUBMITTED", "CALIBRATION", "PENDING_APPROVAL", "APPROVED"] as const;
export type AppraisalStatusValue = (typeof APPRAISAL_STATUSES)[number];
export const APPRAISAL_LABELS: Record<AppraisalStatusValue, string> = {
  GOAL_SETTING: "Setting goals",
  GOALS_SUBMITTED: "Goals awaiting approval",
  GOALS_APPROVED: "Goals approved",
  SELF_SUBMITTED: "Self review done",
  CALIBRATION: "In calibration",
  PENDING_APPROVAL: "Awaiting approval",
  APPROVED: "Final",
};
export function appraisalLabel(status: string): string {
  return (APPRAISAL_LABELS as Record<string, string>)[status] ?? status;
}
