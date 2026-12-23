import { describe, expect, it } from "vitest";
import {
  activeComponents, componentLabel, computeScore, cycleConfigLocked, goalSheetProblem, manualComponents, readSlabs, readWeightage,
  scoreDistribution, scoreProblem, slabFor, slabsProblem, weightageProblem,
} from "../src/lib/performance";

// Example configuration as HR would enter it (nothing here is a product default).
const SLABS = [
  { min: 0, max: 50, label: "Needs improvement", incrementPercent: 0 },
  { min: 50, max: 70, label: "Meets", incrementPercent: 5 },
  { min: 70, max: 90, label: "Exceeds", incrementPercent: 8 },
  { min: 90, max: 100, label: "Outstanding", incrementPercent: 12 },
];

describe("weightage validation", () => {
  it("accepts built-in and custom keys totalling 100", () => {
    expect(weightageProblem({ goals: 60, competencies: 30, attendance: 10 })).toBeNull();
    expect(weightageProblem({ goals: 50, training: 25, safety_score: 25 })).toBeNull();
    expect(weightageProblem({ goals: 33.33, competencies: 33.33, attendance: 33.34 })).toBeNull();
    expect(weightageProblem({ goals: 100, training: 0 })).toBeNull();
  });

  it("refuses bad totals, negatives, decimals and keys", () => {
    expect(weightageProblem({ goals: 60, competencies: 30 })).toMatch(/total 100 \(now 90\)/);
    expect(weightageProblem({ goals: 110, competencies: -10 })).toMatch(/negative/);
    expect(weightageProblem({ goals: 50.005, competencies: 49.995 })).toMatch(/two decimals/);
    expect(weightageProblem({ Goals: 100 })).toMatch(/not a valid component key/);
    expect(weightageProblem({ "1st": 100 })).toMatch(/not a valid component key/);
    expect(weightageProblem({})).toMatch(/at least one/);
    expect(weightageProblem([60, 40])).toMatch(/object/);
    expect(weightageProblem({ goals: "60", competencies: 40 })).toMatch(/must be a number/);
    expect(weightageProblem(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i === 0 ? 100 : 0])))).toMatch(/At most 10/);
  });

  it("reads stored weightage and lists components", () => {
    const w = readWeightage({ goals: 60, competencies: 40, attendance: 0, BAD: 5 });
    expect(w).toEqual({ goals: 60, competencies: 40, attendance: 0 });
    expect(activeComponents(w)).toEqual(["goals", "competencies"]);
    expect(manualComponents(w)).toEqual(["competencies"]);
    expect(componentLabel("goals")).toBe("Goals");
    expect(componentLabel("safety_score")).toBe("Safety score");
    expect(readWeightage(null)).toEqual({});
  });
});

describe("slab validation", () => {
  it("accepts contiguous slabs covering 0-100 in any order", () => {
    expect(slabsProblem(SLABS)).toBeNull();
    expect(slabsProblem([...SLABS].reverse())).toBeNull();
    expect(slabsProblem([{ min: 0, max: 100, label: "All", incrementPercent: 3 }])).toBeNull();
    expect(slabsProblem(SLABS.map((s, i) => ({ ...s, rating: i + 1 })))).toBeNull();
  });

  it("refuses gaps, overlaps, bounds, duplicate labels and bad ratings", () => {
    expect(slabsProblem([SLABS[0], { ...SLABS[1], min: 55 }, SLABS[2], SLABS[3]])).toMatch(/gap between 50 and 55/);
    expect(slabsProblem([SLABS[0], { ...SLABS[1], min: 45 }, SLABS[2], SLABS[3]])).toMatch(/overlap/);
    expect(slabsProblem([{ ...SLABS[0], min: 10 }, ...SLABS.slice(1)])).toMatch(/start at 0/);
    expect(slabsProblem(SLABS.slice(0, 3))).toMatch(/end at 100/);
    expect(slabsProblem([...SLABS.slice(0, 3), { ...SLABS[3], max: 120 }])).toMatch(/within 0-100/);
    expect(slabsProblem([{ ...SLABS[0], max: 0 }, ...SLABS.slice(1)])).toMatch(/min must be below max/);
    expect(slabsProblem([SLABS[0], { ...SLABS[1], label: "needs improvement" }, SLABS[2], SLABS[3]])).toMatch(/Two slabs are labelled/);
    expect(slabsProblem([{ ...SLABS[0], incrementPercent: -1 }, ...SLABS.slice(1)])).toMatch(/increment percent/);
    expect(slabsProblem(SLABS.map((s, i) => ({ ...s, rating: 4 - i })))).toMatch(/Ratings must rise/);
    expect(slabsProblem(SLABS.map((s, i) => ({ ...s, rating: i === 0 ? 120 : i })))).toMatch(/rating must be/);
    expect(slabsProblem([])).toMatch(/at least one/);
    expect(slabsProblem([{ ...SLABS[0], label: "" }])).toMatch(/needs a label/);
  });

  it("reads slabs sorted with default ratings and finds the slab of a score", () => {
    const slabs = readSlabs([...SLABS].reverse());
    expect(slabs.map((s) => [s.label, s.rating])).toEqual([["Needs improvement", 1], ["Meets", 2], ["Exceeds", 3], ["Outstanding", 4]]);
    expect(slabFor(0, slabs)?.label).toBe("Needs improvement");
    expect(slabFor(49.99, slabs)?.label).toBe("Needs improvement");
    expect(slabFor(50, slabs)?.label).toBe("Meets");
    expect(slabFor(89.99, slabs)?.label).toBe("Exceeds");
    expect(slabFor(90, slabs)?.label).toBe("Outstanding");
    expect(slabFor(100, slabs)?.label).toBe("Outstanding");
    expect(slabFor(100.01, slabs)).toBeNull();
    expect(slabFor(null, slabs)).toBeNull();
    expect(slabFor(70, slabs)?.incrementPercent).toBe(8);
  });
});

describe("scoring", () => {
  const weightage = { goals: 60, competencies: 30, attendance: 10 };
  const goals = [
    { id: "g1", title: "Output", weightage: 50, score: 80 },
    { id: "g2", title: "Quality", weightage: 30, score: 90 },
    { id: "g3", title: "Safety", weightage: 20, score: 70 },
  ];

  it("weights goals by goal weightage and components by cycle weightage, with working", () => {
    const result = computeScore({ weightage, goals, components: { competencies: 75, attendance: 95 } });
    // goals = (80*50 + 90*30 + 70*20) / 100 = 81; total = 81*0.6 + 75*0.3 + 95*0.1 = 48.6 + 22.5 + 9.5 = 80.6
    expect(result.goalScore).toBe(81);
    expect(result.score).toBe(80.6);
    expect(result.complete).toBe(true);
    expect(result.parts.map((p) => [p.key, p.contribution])).toEqual([["goals", 48.6], ["competencies", 22.5], ["attendance", 9.5]]);
    expect(result.goals.map((g) => g.contribution)).toEqual([40, 27, 14]);
    expect(result.working).toEqual(["Goals: 81 x 60% = 48.6", "Competencies: 75 x 30% = 22.5", "Attendance: 95 x 10% = 9.5", "Total: 80.6"]);
    expect(slabFor(result.score, readSlabs(SLABS))?.label).toBe("Exceeds");
  });

  it("reports what is missing instead of guessing", () => {
    const partial = computeScore({ weightage, goals: [goals[0], { ...goals[1], score: null }, goals[2]], components: { competencies: 75 } });
    expect(partial.score).toBeNull();
    expect(partial.complete).toBe(false);
    expect(partial.missing).toEqual(["Goal: Quality", "Attendance"]);
    expect(partial.working.at(-1)).toMatch(/incomplete \(2 outstanding\)/);

    const badSheet = computeScore({ weightage, goals: [{ title: "Only", weightage: 60, score: 80 }], components: { competencies: 1, attendance: 1 } });
    expect(badSheet.missing[0]).toMatch(/Goals: Goal weightages must total 100 \(now 60\)/);
    expect(computeScore({ weightage, goals: [], components: { competencies: 1, attendance: 1 } }).missing[0]).toMatch(/Add at least one goal/);
  });

  it("ignores zero-weight components and needs no goals when goals carry no weight", () => {
    const result = computeScore({ weightage: { goals: 0, competencies: 70, custom_kpi: 30 }, goals: [], components: { competencies: 60, custom_kpi: 100 } });
    expect(result.score).toBe(72);
    expect(result.parts.map((p) => p.key)).toEqual(["competencies", "custom_kpi"]);
  });

  it("refuses scores outside 0-100", () => {
    expect(() => computeScore({ weightage, goals: [{ ...goals[0], score: 120 }], components: {} })).toThrow(/between 0 and 100/);
    expect(() => computeScore({ weightage, goals, components: { competencies: -1 } })).toThrow(/between 0 and 100/);
    expect(scoreProblem(50.125)).toMatch(/two decimals/);
    expect(scoreProblem(100)).toBeNull();
  });

  it("checks goal sheets", () => {
    expect(goalSheetProblem(goals)).toBeNull();
    expect(goalSheetProblem([{ title: "A", weightage: 50 }, { title: "B", weightage: 40 }])).toMatch(/now 90/);
    expect(goalSheetProblem([{ title: "A", weightage: 100.5 }])).toMatch(/whole-number/);
    expect(goalSheetProblem([{ title: "A", weightage: 0 }, { title: "B", weightage: 100 }])).toMatch(/whole-number weightage from 1/);
    expect(goalSheetProblem([])).toMatch(/at least one goal/);
  });

  it("counts the distribution by slab", () => {
    const dist = scoreDistribution([10, 55, 60, 95, null, 100, 72], readSlabs(SLABS));
    expect(dist.slabs.map((s) => [s.label, s.count])).toEqual([["Needs improvement", 1], ["Meets", 2], ["Exceeds", 1], ["Outstanding", 2]]);
    expect([dist.scored, dist.unscored]).toEqual([6, 1]);
  });

  it("locks the configuration once reviews start", () => {
    expect(["DRAFT", "OPEN", "REVIEW", "CALIBRATION", "CLOSED"].map(cycleConfigLocked)).toEqual([false, false, true, true, true]);
  });
});
