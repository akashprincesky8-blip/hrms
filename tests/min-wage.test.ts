import { describe, expect, it } from "vitest";
import { checkMinimumWage, minWageBlocks, minWageWarning, rateOfWages, type MinWageInput } from "../src/lib/min-wage";
import { minWagePayload } from "../src/lib/statutory-rules";

// Test values, not notified rates.
const payload = minWagePayload.parse({
  rates: [
    { industry: "Engineering", zone: "Zone I", skillCategory: "SKILLED", basicPerMonth: 15000, vdaPerMonth: 1000, basicPerDay: null, vdaPerDay: null },
    { industry: "Engineering", zone: "Zone I", skillCategory: "UNSKILLED", basicPerMonth: null, vdaPerMonth: null, basicPerDay: 500, vdaPerDay: 50 },
    { industry: "Engineering", zone: "Zone II", skillCategory: "SKILLED", basicPerMonth: 14000, vdaPerMonth: 0, basicPerDay: 600, vdaPerDay: 0 },
  ],
});
const rule = { source: "rule:r-mw v1", payload };
const base: MinWageInput = {
  rule, state: "MH", industry: "engineering ", zone: "zone i", skillCategory: "SKILLED",
  basic: 15000, components: [], workingDaysPerMonth: 26, lopDays: 0,
};

describe("rate of wages for the minimum-wage comparison", () => {
  it("is basic plus DA and VDA only, never HRA, OT or other allowances", () => {
    expect(rateOfWages(10000, [
      { code: "DA", name: "Dearness", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 10 },
      { code: "vda", name: "Variable DA", type: "EARNING", calcType: "FIXED", value: 500 },
      { code: "HRA", name: "House rent", type: "EARNING", calcType: "FIXED", value: 4000 },
      { code: "DA_ADV", name: "Not DA", type: "EARNING", calcType: "FIXED", value: 999 },
      { code: "DA", name: "Deduction named DA", type: "DEDUCTION", calcType: "FIXED", value: 100 },
    ])).toBe(11500);
  });
});

describe("checkMinimumWage", () => {
  it("never guesses: says why it did not check", () => {
    expect(checkMinimumWage({ ...base, state: null })).toEqual({ checked: false, source: "rule:r-mw v1", reason: "the employee's plant has no state",
      state: null, industry: "engineering", zone: "zone i", skillCategory: "SKILLED", required: null, earned: null, shortfall: null, belowMinimum: false });
    expect(checkMinimumWage({ ...base, rule: null })).toMatchObject({ checked: false, source: null, reason: "no published minimum-wage rule for MH" });
    expect(checkMinimumWage({ ...base, skillCategory: null })).toMatchObject({ checked: false, reason: "the employee has no skill category" });
    expect(checkMinimumWage({ ...base, zone: " " })).toMatchObject({ checked: false, reason: "the plant has no minimum-wage industry and zone" });
    expect(checkMinimumWage({ ...base, skillCategory: "CLERICAL" })).toMatchObject({ checked: false, reason: "the MH rule has no row for engineering, zone i, CLERICAL" });
    expect(minWageWarning(checkMinimumWage({ ...base, rule: null }))).toBe("Minimum wage not checked: no published minimum-wage rule for MH");
    expect(minWageWarning(checkMinimumWage({ ...base, skillCategory: null }))).toBe("Minimum wage not checked: the employee has no skill category (rule:r-mw v1)");
  });

  it("compares a monthly rate for the paid days and reports the shortfall", () => {
    const below = checkMinimumWage(base);
    expect(below).toMatchObject({ checked: true, reason: null, basis: "MONTHLY", notifiedRate: 16000, paidDays: 26, rateOfWages: 15000, required: 16000, earned: 15000, shortfall: 1000, belowMinimum: true });
    expect(minWageWarning(below)).toMatch(/^Below minimum wage: basic \+ DA 15000\.00 for 26 paid day\(s\) against 16000\.00 .*shortfall 1000\.00\. Pay was not raised automatically\.$/);
    // DA brings it up to the minimum.
    const ok = checkMinimumWage({ ...base, components: [{ code: "DA", name: "DA", type: "EARNING", calcType: "FIXED", value: 1000 }] });
    expect(ok).toMatchObject({ checked: true, shortfall: 0, belowMinimum: false });
    expect(minWageWarning(ok)).toBeNull();
    // Pro-rated: 13 LOP days halve both sides.
    expect(checkMinimumWage({ ...base, lopDays: 13 })).toMatchObject({ paidDays: 13, required: 8000, earned: 7500, shortfall: 500 });
  });

  it("uses the daily rate times paid days when only daily rates are notified", () => {
    const daily = checkMinimumWage({ ...base, skillCategory: "UNSKILLED", basic: 14000, lopDays: 2 });
    // 550 a day x 24 paid days = 13200; 14000 x 24/26 = 12923.08
    expect(daily).toMatchObject({ checked: true, basis: "DAILY", notifiedRate: 550, paidDays: 24, required: 13200, earned: 12923.08, shortfall: 276.92, belowMinimum: true });
    expect(minWageWarning(daily)).toMatch(/550\.00 a day/);
  });

  it("prefers the monthly rate when both are notified", () => {
    expect(checkMinimumWage({ ...base, zone: "Zone II", basic: 14000 })).toMatchObject({ basis: "MONTHLY", notifiedRate: 14000, belowMinimum: false });
  });
});

describe("minimum-wage block policy", () => {
  it("defaults to warning only", () => {
    expect(minWageBlocks({})).toBe(false);
    expect(minWageBlocks(null)).toBe(false);
    expect(minWageBlocks({ minWage: { block: "yes" } })).toBe(false);
    expect(minWageBlocks({ minWage: { block: true } })).toBe(true);
  });
});
