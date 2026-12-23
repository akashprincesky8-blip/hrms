import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import {
  chooseDayShift, cycleDaysOf, cycleIndex, dayIsWeekOff, daysBetween, parsePattern, patternShapeError, patternStepAt,
  previewPattern, rangesOverlap, rotationShiftIdOn, type PatternStep,
} from "../src/lib/shift-rotation";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
// 2 days A, 2 days B, 1 off (5-day cycle).
const pattern: PatternStep[] = [{ shiftTypeId: "A", days: 2 }, { shiftTypeId: "B", days: 2 }, { shiftTypeId: null, days: 1 }];

describe("rotation day calculation", () => {
  it("measures the cycle and walks the pattern", () => {
    expect(cycleDaysOf(pattern)).toBe(5);
    expect([0, 1, 2, 3, 4].map((i) => patternStepAt(pattern, i)?.shiftTypeId ?? null)).toEqual(["A", "A", "B", "B", null]);
    expect(patternStepAt(pattern, 5)).toBeNull();
  });

  it("cycles from the start date and repeats", () => {
    const cover = { startDate: d("2030-01-01"), endDate: null, offsetDays: 0 };
    const days = Array.from({ length: 11 }, (_, i) => rotationShiftIdOn(pattern, cover, new Date(Date.UTC(2030, 0, 1 + i))));
    expect(days).toEqual(["A", "A", "B", "B", null, "A", "A", "B", "B", null, "A"]);
  });

  it("enters the cycle at the offset", () => {
    const cover = { startDate: d("2030-01-01"), endDate: null, offsetDays: 3 };
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-01"))).toBe("B");
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-02"))).toBeNull();
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-03"))).toBe("A");
    expect(cycleIndex(d("2030-01-01"), 3, d("2030-03-01"), 5)).toBe((daysBetween(d("2030-01-01"), d("2030-03-01")) + 3) % 5);
  });

  it("does not apply before the start or after the end", () => {
    const cover = { startDate: d("2030-01-10"), endDate: d("2030-01-12"), offsetDays: 0 };
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-09"))).toBeUndefined();
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-12"))).toBe("B");
    expect(rotationShiftIdOn(pattern, cover, d("2030-01-13"))).toBeUndefined();
  });

  it("crosses months and leap days", () => {
    const cover = { startDate: d("2028-02-27"), endDate: null, offsetDays: 0 };
    expect(rotationShiftIdOn(pattern, cover, d("2028-02-29"))).toBe("B");
    expect(rotationShiftIdOn(pattern, cover, d("2028-03-02"))).toBeNull();
  });

  it("previews a pattern", () => {
    expect(previewPattern(pattern, d("2030-01-01"), 4, 3)).toEqual([
      { date: "2030-01-01", shiftTypeId: null }, { date: "2030-01-02", shiftTypeId: "A" }, { date: "2030-01-03", shiftTypeId: "A" },
    ]);
  });

  it("validates pattern shape", () => {
    expect(patternShapeError(pattern)).toBeNull();
    expect(patternShapeError([])).toMatch(/at least one step/);
    expect(patternShapeError([{ shiftTypeId: null, days: 7 }])).toMatch(/working day/);
    expect(patternShapeError([{ shiftTypeId: "A", days: 0 }])).toMatch(/at least one day/);
    expect(patternShapeError([{ shiftTypeId: "A", days: 400 }])).toMatch(/at most/);
    expect(parsePattern([{ shiftTypeId: "A", days: 2 }, { shiftTypeId: "", days: 1 }, { days: "x" }, null])).toEqual([{ shiftTypeId: "A", days: 2 }, { shiftTypeId: null, days: 1 }]);
    expect(parsePattern("nope")).toEqual([]);
  });

  it("detects overlapping ranges, open-ended included", () => {
    expect(rangesOverlap({ startDate: d("2030-01-01"), endDate: d("2030-01-10") }, { startDate: d("2030-01-10"), endDate: null })).toBe(true);
    expect(rangesOverlap({ startDate: d("2030-01-01"), endDate: d("2030-01-09") }, { startDate: d("2030-01-10"), endDate: null })).toBe(false);
    expect(rangesOverlap({ startDate: d("2030-02-01"), endDate: null }, { startDate: d("2030-01-01"), endDate: null })).toBe(true);
  });
});

describe("day resolution order", () => {
  const S = (id: string, workingDays = 6) => ({ id, workingDays });
  const site = S("site"); const roster = S("roster"); const rot = S("rot"); const def = S("default"); const first = S("first");
  const rotation = { startDate: d("2030-01-01"), shiftTypeId: "rot", shift: rot };

  it("site beats roster beats rotation beats default beats first shift", () => {
    const rosterRow = { startDate: d("2030-01-05"), endDate: null, shift: roster };
    expect(chooseDayShift({ site, roster: rosterRow, rotation, defaultShift: def, fallback: first })).toEqual({ shift: site, source: "SITE", weekOff: false });
    expect(chooseDayShift({ roster: rosterRow, rotation, defaultShift: def, fallback: first })).toEqual({ shift: roster, source: "ROSTER", weekOff: false });
    expect(chooseDayShift({ rotation, defaultShift: def, fallback: first })).toEqual({ shift: rot, source: "ROTATION", weekOff: false });
    expect(chooseDayShift({ defaultShift: def, fallback: first })).toEqual({ shift: def, source: "DEFAULT", weekOff: null });
    expect(chooseDayShift({ fallback: first })).toEqual({ shift: first, source: "FALLBACK", weekOff: null });
    expect(chooseDayShift({})).toEqual({ shift: null, source: "NONE", weekOff: null });
  });

  it("an older open-ended roster row is replaced by a newer rotation; a dated range is not", () => {
    const standing = { startDate: d("2029-06-01"), endDate: null, shift: roster };
    expect(chooseDayShift({ roster: standing, rotation }).source).toBe("ROTATION");
    const ranged = { startDate: d("2029-12-30"), endDate: d("2030-01-03"), shift: roster };
    expect(chooseDayShift({ roster: ranged, rotation }).source).toBe("ROSTER");
    expect(chooseDayShift({ roster: standing }).source).toBe("ROSTER");
  });

  it("a rotation week-off is off and keeps a shift for timing; the company rule applies without a rotation", () => {
    const off = chooseDayShift({ rotation: { startDate: d("2030-01-01"), shiftTypeId: null, shift: null }, defaultShift: def, fallback: first });
    expect(off).toEqual({ shift: def, source: "ROTATION", weekOff: true });
    const sunday = d("2030-01-06");
    const monday = d("2030-01-07");
    expect(dayIsWeekOff(off, monday, 0)).toBe(true);
    // Rotation working day on the company's weekly off (Sunday) is a working day.
    expect(dayIsWeekOff(chooseDayShift({ rotation }), sunday, 0)).toBe(false);
    // No rotation: Sunday off, Monday working, as before.
    expect(dayIsWeekOff(chooseDayShift({ defaultShift: def }), sunday, 0)).toBe(true);
    expect(dayIsWeekOff(chooseDayShift({ defaultShift: def }), monday, 0)).toBe(false);
    expect(dayIsWeekOff(chooseDayShift({ defaultShift: S("d7", 7) }), sunday, 0)).toBe(false);
  });

  it("ignores a rotation whose shift no longer exists", () => {
    expect(chooseDayShift({ rotation: { startDate: d("2030-01-01"), shiftTypeId: "gone", shift: null }, defaultShift: def })).toEqual({ shift: def, source: "DEFAULT", weekOff: null });
  });
});
