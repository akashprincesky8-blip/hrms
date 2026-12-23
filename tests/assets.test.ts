import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASSET_POLICY, assertProposedAmount, assetInputError, assetPolicySchema, bookValue, completedMonths, readAssetPolicy,
  recoveryWorking, serviceMonths, wdvRate, type AssetPolicy, type RecoveryInput,
} from "../src/lib/assets";

const d = (day: string) => new Date(`${day}T00:00:00.000Z`);

describe("asset months", () => {
  it("counts completed months and service including the last day", () => {
    expect(completedMonths(d("2025-01-15"), d("2025-03-14"))).toBe(1);
    expect(completedMonths(d("2025-01-15"), d("2025-03-15"))).toBe(2);
    expect(completedMonths(d("2025-03-15"), d("2025-01-15"))).toBe(0);
    expect(serviceMonths(d("2026-01-01"), d("2026-06-30"))).toBe(6);
    expect(serviceMonths(d("2026-01-01"), d("2026-06-29"))).toBe(5);
  });
});

describe("book value", () => {
  const slm = { purchaseCost: 36000, purchaseDate: d("2025-01-01"), depreciationMethod: "SLM", usefulLifeMonths: 36, salvageValue: 0 };

  it("NONE carries the cost; no cost means nothing to recover", () => {
    expect(bookValue({ purchaseCost: 5000, purchaseDate: d("2020-01-01"), depreciationMethod: "NONE" }, d("2026-01-01")).value).toBe(5000);
    const none = bookValue({ purchaseCost: null, depreciationMethod: "SLM", usefulLifeMonths: 12 }, d("2026-01-01"));
    expect(none.value).toBe(0);
    expect(none.working).toMatch(/No purchase cost/);
  });

  it("SLM writes cost down to salvage evenly over the life", () => {
    expect(bookValue(slm, d("2026-01-01")).value).toBe(24000);
    expect(bookValue({ ...slm, salvageValue: 6000 }, d("2026-01-01")).value).toBe(26000); // 36000 - 30000 x 12/36
    expect(bookValue({ ...slm, salvageValue: 6000 }, d("2028-05-01")).value).toBe(6000); // past the life: salvage
    expect(bookValue(slm, d("2024-06-01")).value).toBe(36000); // before purchase: age 0
    expect(bookValue(slm, d("2026-01-01")).working).toMatch(/SLM: cost INR 36000\.00 - \(cost - salvage INR 0\.00\) x 12\/36/);
  });

  it("WDV derives the rate from life and salvage and never goes below salvage", () => {
    const wdv = { purchaseCost: 100000, purchaseDate: d("2025-01-01"), depreciationMethod: "WDV", usefulLifeMonths: 60, salvageValue: 10000 };
    expect(wdvRate(100000, 10000, 60)).toBe(0.369); // 1 - 0.1 ^ (12 / 60)
    const year = bookValue(wdv, d("2026-01-01"));
    expect(year.value).toBe(63095.73); // 100000 x 0.1 ^ (12 / 60)
    expect(year.annualRate).toBe(0.369);
    expect(bookValue(wdv, d("2027-01-01")).value).toBe(39810.72);
    expect(bookValue(wdv, d("2030-01-01")).value).toBe(10000);
    expect(bookValue(wdv, d("2035-01-01")).value).toBe(10000);
    // No salvage: the rate comes from the 5% residual (policy wdvResidualPercent), the floor stays 0.
    const noSalvage = bookValue({ ...wdv, salvageValue: null }, d("2026-01-01"));
    expect(noSalvage.annualRate).toBe(0.4507);
    expect(noSalvage.value).toBe(54928.03);
    expect(bookValue({ ...wdv, salvageValue: null }, d("2030-01-01")).value).toBe(0);
    for (const on of ["2025-06-01", "2026-07-01", "2028-03-01", "2029-12-01"]) {
      const v = bookValue(wdv, d(on)).value;
      expect(v).toBeGreaterThanOrEqual(10000);
      expect(v).toBeLessThanOrEqual(100000);
    }
  });

  it("does not depreciate SLM / WDV without a useful life and clamps salvage to cost", () => {
    expect(bookValue({ purchaseCost: 1000, purchaseDate: d("2020-01-01"), depreciationMethod: "WDV" }, d("2026-01-01")).value).toBe(1000);
    expect(bookValue({ purchaseCost: 1000, purchaseDate: d("2020-01-01"), depreciationMethod: "SLM", usefulLifeMonths: 12, salvageValue: 5000 }, d("2026-01-01")).value).toBe(1000);
  });

  it("validates register input", () => {
    expect(assetInputError({ depreciationMethod: "SLM", purchaseCost: 1000 }, d("2026-01-01"))).toMatch(/useful life/);
    expect(assetInputError({ depreciationMethod: "WDV", usefulLifeMonths: 12 }, d("2026-01-01"))).toMatch(/purchase cost/);
    expect(assetInputError({ depreciationMethod: "NONE", purchaseCost: 100, salvageValue: 200 }, d("2026-01-01"))).toMatch(/Salvage/);
    expect(assetInputError({ depreciationMethod: "NONE", purchaseDate: "2026-02-01" }, d("2026-01-01"))).toMatch(/future/);
    expect(assetInputError({ depreciationMethod: "SLM", purchaseCost: 1000, usefulLifeMonths: 12, salvageValue: 100, purchaseDate: "2025-01-01" }, d("2026-01-01"))).toBeNull();
  });
});

describe("asset policy", () => {
  it("documents its defaults", () => {
    expect(DEFAULT_ASSET_POLICY).toEqual({
      minServiceMonths: 6, belowMinService: "BOOK_VALUE", atOrAboveMinService: "LOSS_ONLY",
      conditionFactors: { GOOD: 0, FAIR: 0.25, DAMAGED: 0.6, LOST: 1, NOT_RETURNED: 1 },
      maxRecoveryPercentOfBookValue: 100, maxRecoveryAmount: null, wdvResidualPercent: 5,
    });
  });

  it("merges partial settings and falls back on invalid ones", () => {
    const partial = readAssetPolicy({ minServiceMonths: 3, conditionFactors: { FAIR: 0.5 } });
    expect(partial.source).toBe("settings");
    expect(partial.policy.minServiceMonths).toBe(3);
    expect(partial.policy.conditionFactors).toEqual({ GOOD: 0, FAIR: 0.5, DAMAGED: 0.6, LOST: 1, NOT_RETURNED: 1 });
    expect(readAssetPolicy(null)).toEqual({ policy: DEFAULT_ASSET_POLICY, source: "default" });
    expect(readAssetPolicy({ minServiceMonths: -1 })).toEqual({ policy: DEFAULT_ASSET_POLICY, source: "default (stored policy invalid)" });
    expect(assetPolicySchema.safeParse({ conditionFactors: { LOST: 1.5 } }).success).toBe(false);
    expect(assetPolicySchema.safeParse({ maxRecoveryPercentOfBookValue: 120 }).success).toBe(false);
    expect(assetPolicySchema.safeParse({ belowMinService: "FULL_VALUE" }).success).toBe(false);
  });
});

describe("recovery working", () => {
  const asset = { purchaseCost: 36000, purchaseDate: d("2025-01-01"), depreciationMethod: "SLM", usefulLifeMonths: 36, salvageValue: 0 }; // 24000 on 2026-01-01
  const base = (over: Partial<RecoveryInput> = {}, policy: Partial<AssetPolicy> = {}): RecoveryInput => ({
    policy: { ...DEFAULT_ASSET_POLICY, ...policy }, asset, condition: "DAMAGED", conditionAtIssue: "GOOD",
    dateOfJoining: d("2025-09-01"), serviceEnd: d("2025-12-31"), on: d("2026-01-01"), ...over,
  });

  it("below the minimum service recovers book value x condition, even for wear", () => {
    const fair = recoveryWorking(base({ condition: "FAIR" }));
    expect(fair).toMatchObject({ serviceMonths: 4, belowMinService: true, rule: "BOOK_VALUE", eligible: true, conditionFactor: 0.25, raw: 6000, cap: 6000 });
    expect(fair.bookValue.value).toBe(24000);
    expect(fair.lines.join("\n")).toMatch(/below the minimum of 6 month\(s\)/);
    expect(recoveryWorking(base()).cap).toBe(14400); // 24000 x 0.6
    expect(recoveryWorking(base({ condition: "GOOD" })).cap).toBe(0);
  });

  it("at or above the minimum service charges only damage or loss by default", () => {
    const above = { dateOfJoining: d("2020-01-01") };
    const fair = recoveryWorking(base({ ...above, condition: "FAIR" }));
    expect(fair).toMatchObject({ belowMinService: false, rule: "LOSS_ONLY", eligible: false, cap: 0 });
    expect(fair.lines.join("\n")).toMatch(/ordinary wear/);
    expect(recoveryWorking(base({ ...above, condition: "DAMAGED" })).cap).toBe(14400);
    expect(recoveryWorking(base({ ...above, condition: "NOT_RETURNED" })).cap).toBe(24000);
    expect(recoveryWorking(base({ ...above, condition: "LOST" }, { atOrAboveMinService: "NONE" })).cap).toBe(0);
    // A configurable minimum: 3 months makes four months "at or above".
    expect(recoveryWorking(base({ condition: "FAIR" }, { minServiceMonths: 3 })).cap).toBe(0);
  });

  it("caps by percent of book value and by amount, and ignores condition already present at issue", () => {
    expect(recoveryWorking(base({ condition: "LOST" }, { maxRecoveryPercentOfBookValue: 50 })).cap).toBe(12000);
    expect(recoveryWorking(base({ condition: "LOST" }, { maxRecoveryAmount: 1000 })).cap).toBe(1000);
    expect(recoveryWorking(base({ condition: "FAIR", conditionAtIssue: "FAIR" })).cap).toBe(0);
    expect(recoveryWorking(base({ condition: "LOST", conditionAtIssue: "FAIR" })).cap).toBe(24000);
    // Never a full-value deduction of the purchase cost: depreciation applies first.
    expect(recoveryWorking(base({ condition: "LOST" })).cap).toBeLessThan(36000);
  });

  it("HR may propose the cap or less with a note, never more", () => {
    expect(() => assertProposedAmount(14400, 14400)).not.toThrow();
    expect(() => assertProposedAmount(14400.01, 14400)).toThrow(/cannot exceed the computed INR 14400\.00/);
    expect(() => assertProposedAmount(10000, 14400)).toThrow(/Add a note/);
    expect(() => assertProposedAmount(10000, 14400, "Partly insured")).not.toThrow();
    expect(() => assertProposedAmount(0, 14400, "x")).toThrow(/above zero/);
    expect(() => assertProposedAmount(10, 0, "x")).toThrow(/Nothing is recoverable/);
  });
});
