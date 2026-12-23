import { describe, expect, it } from "vitest";
import type { StatutoryRule } from "@prisma/client";
import {
  allowedDeductions, annualTax, countedItems, fyMonths, fyOf, fyQuarter, isFy, monthlyTds, monthsRemainingIncluding,
  payslipTaxableGross, payslipTds, taxRulesFor, type TaxRuleSet,
} from "../src/lib/income-tax";
import { normalizeRule, parsePayload, planPublish, ruleFor } from "../src/lib/statutory-rules";

// Test-only numbers: arbitrary shapes chosen for easy arithmetic, not statutory values.
const base: TaxRuleSet = {
  regime: "NEW",
  slabs: [{ upto: 100_000, rate: 0 }, { upto: 200_000, rate: 10 }, { upto: null, rate: 20 }],
  standardDeduction: 50_000, rebateLimit: 0, cessRate: 0, source: "test",
};

describe("financial year helpers", () => {
  it("maps months to the April–March year", () => {
    expect(fyOf("2026-04")).toBe("2026-27");
    expect(fyOf("2027-03")).toBe("2026-27");
    expect(fyOf("2026-03")).toBe("2025-26");
    expect(fyOf("2099-12")).toBe("2099-00");
    expect(() => fyOf("2026-13")).toThrow();
    expect(isFy("2026-27")).toBe(true);
    expect(isFy("2026-28")).toBe(false);
    expect(fyMonths("2026-27")).toEqual(["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]);
    expect(monthsRemainingIncluding("2026-04")).toBe(12);
    expect(monthsRemainingIncluding("2027-03")).toBe(1);
    expect([fyQuarter("2026-06"), fyQuarter("2026-07"), fyQuarter("2027-01")]).toEqual([1, 2, 4]);
  });
});

describe("annual tax", () => {
  it("applies slab rates to the part of income in each slab", () => {
    expect(annualTax(base, 50_000)).toEqual({ tax: 0, rebate: 0, surcharge: 0, cess: 0, total: 0 });
    expect(annualTax(base, 150_000).total).toBe(5_000);
    expect(annualTax(base, 250_000).total).toBe(20_000);
    expect(annualTax(base, -5).total).toBe(0);
  });

  it("adds cess on tax after rebate and surcharge", () => {
    expect(annualTax({ ...base, cessRate: 4 }, 250_000)).toEqual({ tax: 20_000, rebate: 0, surcharge: 0, cess: 800, total: 20_800 });
  });

  it("gives the rebate up to the limit, capped at the maximum", () => {
    const r = { ...base, rebateLimit: 200_000, cessRate: 4 };
    expect(annualTax(r, 150_000)).toEqual({ tax: 5_000, rebate: 5_000, surcharge: 0, cess: 0, total: 0 });
    expect(annualTax(r, 200_000).total).toBe(0);
    expect(annualTax({ ...r, rebateMax: 3_000 }, 150_000)).toEqual({ tax: 5_000, rebate: 3_000, surcharge: 0, cess: 80, total: 2_080 });
    // No marginal relief: one rupee over the limit pays the full slab tax.
    expect(annualTax(r, 201_000).rebate).toBe(0);
  });

  it("applies marginal relief just above the rebate limit when the rule says so", () => {
    const r = { ...base, rebateLimit: 200_000, rebateMarginalRelief: true };
    // Slab tax 10,200, but tax may not exceed the 1,000 above the limit.
    expect(annualTax(r, 201_000)).toMatchObject({ tax: 10_200, rebate: 9_200, total: 1_000 });
    // Far above the limit relief no longer helps.
    expect(annualTax(r, 400_000)).toMatchObject({ tax: 50_000, rebate: 0, total: 50_000 });
  });

  it("charges surcharge from the highest band with marginal relief at the threshold", () => {
    const r = { ...base, surchargeSlabs: [{ above: 1_000_000, rate: 10 }, { above: 2_000_000, rate: 15 }] };
    expect(annualTax(r, 1_000_000).surcharge).toBe(0);
    // Tax 170,020; 10% would be 17,002 but tax + surcharge may not exceed 170,000 + 100.
    expect(annualTax(r, 1_000_100)).toMatchObject({ tax: 170_020, surcharge: 80, total: 170_100 });
    expect(annualTax(r, 1_500_000)).toMatchObject({ tax: 270_000, surcharge: 27_000 });
    // At the next band the relief is measured from the lower band's total.
    const at2m = annualTax(r, 2_000_000);
    expect(at2m).toMatchObject({ tax: 370_000, surcharge: 37_000 });
    expect(annualTax(r, 2_000_100).total).toBe(at2m.total + 100);
    expect(annualTax(r, 3_000_000)).toMatchObject({ tax: 570_000, surcharge: 85_500 });
  });
});

describe("deductions and monthly TDS", () => {
  it("allows only the sections the rule lists, within their limits", () => {
    const r = { ...base, regime: "OLD" as const, sectionCaps: { "80C": 150_000, "80D": true, HRA: false } };
    expect(allowedDeductions(r, [
      { section: "80C", amount: 120_000 }, { section: "80C", amount: 80_000 }, { section: "80D", amount: 30_000 },
      { section: "80E", amount: 5_000 }, { section: "HRA", amount: 9_000 }, { section: "80D", amount: -10 },
    ])).toEqual({ total: 180_000, bySection: { "80C": 150_000, "80D": 30_000, "80E": 0, HRA: 0 } });
    expect(allowedDeductions(base, [{ section: "80C", amount: 1 }])).toEqual({ total: 0, bySection: { "80C": 0 } });
  });

  it("uses verified amounts when verified, declared when submitted, none otherwise", () => {
    const itemsJson = [{ section: "80C", declared: 100, verified: 60 }];
    expect(countedItems({ status: "VERIFIED", itemsJson })).toEqual([{ section: "80C", amount: 60 }]);
    expect(countedItems({ status: "SUBMITTED", itemsJson })).toEqual([{ section: "80C", amount: 100 }]);
    expect(countedItems({ status: "DRAFT", itemsJson })).toEqual([]);
    expect(countedItems(null)).toEqual([]);
  });

  it("spreads the remaining annual tax over the remaining months", () => {
    // Taxable 600,000 - 50,000 = 550,000 -> 10,000 + 70,000 = 80,000 a year.
    const input = { rules: base, projectedAnnualGross: 600_000, deductions: 0, tdsDeductedSoFar: 0, monthsRemainingIncludingThis: 12 };
    expect(monthlyTds(input)).toBe(6_667);
    expect(monthlyTds({ ...input, tdsDeductedSoFar: 40_000, monthsRemainingIncludingThis: 4 })).toBe(10_000);
    // Previous employer: income adds to taxable income, its TDS counts as paid.
    expect(monthlyTds({ ...input, previousEmployerIncome: 100_000, previousEmployerTds: 20_000, monthsRemainingIncludingThis: 10 })).toBe(8_000);
    expect(monthlyTds({ ...input, deductions: 50_000, monthsRemainingIncludingThis: 1 })).toBe(70_000);
    // Over-deducted already: never negative.
    expect(monthlyTds({ ...input, tdsDeductedSoFar: 90_000, monthsRemainingIncludingThis: 2 })).toBe(0);
    expect(monthlyTds({ ...input, monthsRemainingIncludingThis: 0 })).toBe(80_000);
  });

  it("reads taxable gross and TDS from payslip lines", () => {
    const slip = { grossEarnings: "50000.00", componentsJson: { lines: [{ code: "LOP", type: "DEDUCTION", amount: 2000 }, { code: "TDS", type: "DEDUCTION", amount: 1500 }] } };
    expect(payslipTaxableGross(slip)).toBe(48_000);
    expect(payslipTds(slip)).toBe(1_500);
    expect(payslipTds({ componentsJson: null })).toBe(0);
  });
});

const tdsPayload = (regime: "OLD" | "NEW", extra: Record<string, unknown> = {}) => ({
  regime, slabs: [{ upto: 100, rate: 0 }, { upto: null, rate: 10 }], standardDeduction: 10, rebateLimit: 0, rebateMarginalRelief: false, cessRate: 1, ...extra,
});
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
let seq = 0;
function rule(over: Partial<StatutoryRule>): StatutoryRule {
  seq++;
  return {
    id: `t${seq}`, companyId: "c", kind: "TDS", state: null, effectiveFrom: day("2030-04-01"), effectiveTo: day("2031-03-31"), payloadJson: tdsPayload("NEW"),
    sourceRef: "Finance Act 2030", notes: null, status: "PUBLISHED", version: seq, supersedesId: null, createdById: "a", reviewedById: "b",
    reviewedAt: null, publishedById: "b", publishedAt: null, createdAt: new Date(), updatedAt: new Date(), ...over,
  };
}

describe("TDS statutory rule kind", () => {
  it("validates slabs, surcharge bands and section caps", () => {
    const parsed = parsePayload("TDS", tdsPayload("OLD", { sectionCaps: { "80C": 150, HRA: true, "80D": false } }));
    expect(parsed.success && parsed.data.sectionCaps).toEqual([{ section: "80C", limit: 150 }, { section: "HRA", limit: null }]);
    expect(parsed.success && parsed.data.surchargeSlabs).toEqual([]);
    const fail = (payload: unknown) => { const r = parsePayload("TDS", payload); return r.success ? "" : r.message; };
    expect(fail(tdsPayload("NEW", { slabs: [{ upto: 100, rate: 0 }] }))).toMatch(/last slab must have no upper limit/);
    expect(fail(tdsPayload("NEW", { slabs: [{ upto: 100, rate: 0 }, { upto: 50, rate: 5 }, { upto: null, rate: 10 }] }))).toMatch(/Slab 2 .*ascending/);
    expect(fail(tdsPayload("NEW", { slabs: [{ upto: null, rate: 0 }, { upto: null, rate: 10 }] }))).toMatch(/must be the last one/);
    expect(fail(tdsPayload("NEW", { surchargeSlabs: [{ above: 200, rate: 10 }, { above: 100, rate: 15 }] }))).toMatch(/Band 2/);
    expect(fail(tdsPayload("NEW", { sectionCaps: [{ section: "80C", limit: 1 }, { section: "80C", limit: 2 }] }))).toMatch(/only once/);
    expect(fail(tdsPayload("NEW", { sectionCaps: [{ section: "80Z", limit: 1 }] }))).toMatch(/Section/);
    expect(fail({ ...tdsPayload("NEW"), regime: "MIDDLE" })).toMatch(/Tax regime/);
  });

  it("covers exactly one financial year and stays central", () => {
    const input = { kind: "TDS", effectiveFrom: "2030-04-01", payload: tdsPayload("NEW"), sourceRef: "Finance Act 2030, First Schedule" };
    expect(normalizeRule(input)).toMatchObject({ state: null, effectiveTo: day("2031-03-31") });
    expect(normalizeRule({ ...input, effectiveTo: "2031-03-31" }).effectiveTo).toEqual(day("2031-03-31"));
    expect(() => normalizeRule({ ...input, effectiveFrom: "2030-05-01" })).toThrow(/1 April/);
    expect(() => normalizeRule({ ...input, effectiveTo: "2031-06-30" })).toThrow(/2031-03-31/);
    expect(() => normalizeRule({ ...input, state: "MH" })).toThrow(/central rule/);
  });

  it("keeps OLD and NEW regime timelines apart when publishing", () => {
    const oldRule = rule({ payloadJson: tdsPayload("OLD") });
    const newRule = rule({ payloadJson: tdsPayload("NEW") });
    // A NEW-regime rule for the same year does not touch the OLD one.
    expect(planPublish(rule({ status: "REVIEWED", payloadJson: tdsPayload("NEW"), supersedesId: newRule.id }), [oldRule, newRule])).toEqual([{ type: "retire", id: newRule.id, version: newRule.version }]);
    expect(planPublish(rule({ status: "REVIEWED", payloadJson: tdsPayload("OLD"), effectiveFrom: day("2031-04-01"), effectiveTo: day("2032-03-31") }), [oldRule, newRule])).toEqual([]);
    // Same regime, same year, not a new version: refused.
    expect(() => planPublish(rule({ status: "REVIEWED", payloadJson: tdsPayload("OLD") }), [oldRule, newRule])).toThrow(/overlap/);
    // A draft copied without an end date must be fixed before publishing.
    expect(() => planPublish(rule({ status: "REVIEWED", effectiveTo: null }), [])).toThrow(/one financial year/);
  });

  it("looks a TDS rule up by regime", async () => {
    const rows = [rule({ payloadJson: tdsPayload("OLD") }), rule({ payloadJson: tdsPayload("NEW", { cessRate: 2 }) })];
    const fake = { statutoryRule: { findMany: async () => rows } };
    expect((await ruleFor(fake as never, { companyId: "c", kind: "TDS", on: day("2030-04-01"), regime: "NEW" }))?.payload.cessRate).toBe(2);
    expect((await ruleFor(fake as never, { companyId: "c", kind: "TDS", on: day("2030-04-01"), regime: "OLD" }))?.payload.cessRate).toBe(1);
    await expect(ruleFor(fake as never, { companyId: "c", kind: "TDS", on: day("2030-04-01") })).rejects.toThrow(/per regime/);
  });
});

describe("taxRulesFor", () => {
  const settings = { payrollJson: { tdsSlabs: [{ upto: 300, rate: 0 }, { upto: Number.MAX_SAFE_INTEGER, rate: 5 }], standardDeduction: 7, tdsRebateLimit: 500, tdsCessRate: 3 } };
  const fakeDb = (rows: StatutoryRule[]) => ({
    statutoryRule: { findMany: async () => rows },
    company: { findUnique: async () => ({ id: "c", country: "IN", timezone: "Asia/Kolkata", settings }) },
  });

  it("uses the published rule of the regime and names its source", async () => {
    const rules = await taxRulesFor(fakeDb([rule({ payloadJson: tdsPayload("OLD", { sectionCaps: [{ section: "80C", limit: 150 }, { section: "HRA", limit: null }] }), version: 4 })]) as never, "c", "2030-31", "OLD");
    expect(rules).toMatchObject({ regime: "OLD", standardDeduction: 10, sectionCaps: { "80C": 150, HRA: true } });
    expect(rules?.source).toMatch(/Published TDS rule v4 \(Finance Act 2030\)/);
  });

  it("falls back to company payroll settings for the NEW regime only", async () => {
    const rules = await taxRulesFor(fakeDb([]) as never, "c", "2030-31", "NEW");
    expect(rules).toMatchObject({ source: "company payroll settings", standardDeduction: 7, rebateLimit: 500, cessRate: 3, sectionCaps: {}, rebateMarginalRelief: true });
    expect(rules?.slabs).toEqual([{ upto: 300, rate: 0 }, { upto: null, rate: 5 }]);
    expect(await taxRulesFor(fakeDb([]) as never, "c", "2030-31", "OLD")).toBeNull();
  });
});
