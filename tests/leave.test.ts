import { describe, expect, it } from "vitest";
import {
  computeOpeningBalance,
  openingCarriedForward,
  openingEntitlement,
  resolveOpeningBalance,
  type LeaveTypeLike,
} from "../src/lib/leave";

const quotaOnly: LeaveTypeLike = { annualQuota: 12, accrualPerMonth: 0, isCarryForward: false, maxCarryForward: 0 };
const accrual: LeaveTypeLike = { annualQuota: 12, accrualPerMonth: 1, isCarryForward: true, maxCarryForward: 15 };

describe("openingEntitlement", () => {
  it("grants the full quota when monthly accrual is not configured", () => {
    expect(openingEntitlement(quotaOnly, 2026, new Date(Date.UTC(2026, 6, 15)))).toBe(12);
  });

  it("accrues from the joining month for mid-year joiners", () => {
    // Joined 15 Jul 2026 → Jul..Dec = 6 months × 1 = 6 days.
    expect(openingEntitlement(accrual, 2026, new Date(Date.UTC(2026, 6, 15)))).toBe(6);
  });

  it("grants the full quota to employees who joined before the year", () => {
    expect(openingEntitlement(accrual, 2026, new Date(Date.UTC(2024, 2, 1)))).toBe(12);
  });

  it("caps accrual at the annual quota", () => {
    const fast: LeaveTypeLike = { ...accrual, accrualPerMonth: 2 };
    expect(openingEntitlement(fast, 2026, new Date(Date.UTC(2026, 0, 5)))).toBe(12);
  });

  it("grants nothing for a balance year before joining", () => {
    expect(openingEntitlement(accrual, 2025, new Date(Date.UTC(2026, 0, 5)))).toBe(0);
  });
});

describe("openingCarriedForward", () => {
  it("carries unused days minus pending requests", () => {
    // 15 entitled + 5 carried − 8 used − 2 pending = 10 unused.
    const prior = { entitled: 15, carriedForward: 5, used: 8, pending: 2 };
    expect(openingCarriedForward(accrual, prior)).toBe(10);
  });

  it("applies the carry-forward cap", () => {
    const prior = { entitled: 30, carriedForward: 0, used: 0, pending: 0 };
    expect(openingCarriedForward({ ...accrual, maxCarryForward: 5 }, prior)).toBe(5);
  });

  it("returns 0 when carry-forward is disabled or there is no prior balance", () => {
    const prior = { entitled: 10, carriedForward: 0, used: 0, pending: 0 };
    expect(openingCarriedForward({ ...accrual, isCarryForward: false }, prior)).toBe(0);
    expect(openingCarriedForward(accrual, null)).toBe(0);
    expect(openingCarriedForward(accrual, undefined)).toBe(0);
  });

  it("never carries a negative balance forward", () => {
    const prior = { entitled: 10, carriedForward: 0, used: 9, pending: 3 };
    expect(openingCarriedForward(accrual, prior)).toBe(0);
  });
});

describe("computeOpeningBalance", () => {
  it("combines prorated entitlement with capped carry-forward", () => {
    const prior = { entitled: 12, carriedForward: 0, used: 4, pending: 0 };
    const result = computeOpeningBalance(accrual, 2026, new Date(Date.UTC(2026, 6, 15)), prior);
    expect(result).toEqual({ entitled: 6, carriedForward: 8 });
  });
});

describe("resolveOpeningBalance (missing prior-year rows)", () => {
  const el = { annualQuota: 15, accrualPerMonth: 0, isCarryForward: true, maxCarryForward: 15 };
  const joined = new Date(Date.UTC(2023, 0, 10));

  it("carries forward a year in which no leave was applied", () => {
    // 2025 has no row: 15 unused days still carry into 2026.
    expect(resolveOpeningBalance(el, 2026, joined, new Map())).toEqual({ entitled: 15, carriedForward: 15 });
  });

  it("uses a stored prior row when one exists", () => {
    const rows = new Map([[2025, { entitled: 15, carriedForward: 0, used: 10, pending: 2 }]]);
    expect(resolveOpeningBalance(el, 2026, joined, rows).carriedForward).toBe(3);
  });

  it("does not accrue before the first tracked year", () => {
    expect(resolveOpeningBalance(el, 2026, joined, new Map(), 2026).carriedForward).toBe(0);
    expect(resolveOpeningBalance(el, 2023, joined, new Map()).carriedForward).toBe(0);
  });

  it("chains several missing years without an uncapped type running away", () => {
    const uncapped = { ...el, maxCarryForward: 0 };
    // 2023, 2024, 2025 unused → 45 carried into 2026.
    expect(resolveOpeningBalance(uncapped, 2026, joined, new Map()).carriedForward).toBe(45);
    expect(resolveOpeningBalance({ ...el, isCarryForward: false }, 2026, joined, new Map()).carriedForward).toBe(0);
  });
});
