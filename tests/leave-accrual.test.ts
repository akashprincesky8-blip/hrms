import { describe, expect, it } from "vitest";
import { chargeableLeaveDays, lapsingDays, monthlyAccrued, openingEntitlement, resolveOpeningBalance, syncedEntitled, type LeaveTypeLike } from "../src/lib/leave";

const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const monthly: LeaveTypeLike = { annualQuota: 12, accrualPerMonth: 1.5, isCarryForward: true, maxCarryForward: 0, accrualMode: "MONTHLY" };

describe("monthly accrual (G3)", () => {
  it("credits each completed month of the year, capped at the quota", () => {
    const joined = utc(2020, 1, 1);
    expect(monthlyAccrued(monthly, 2031, joined, utc(2031, 1, 20))).toBe(0);
    expect(monthlyAccrued(monthly, 2031, joined, utc(2031, 4, 1))).toBe(4.5);
    expect(monthlyAccrued(monthly, 2031, joined, utc(2031, 12, 31))).toBe(12); // 11 x 1.5 = 16.5, capped
    expect(monthlyAccrued(monthly, 2031, joined, utc(2032, 1, 1))).toBe(12);
    expect(monthlyAccrued(monthly, 2031, joined, utc(2030, 6, 1))).toBe(0);
  });

  it("counts from the joining month for joiners of the year, as ANNUAL proration does", () => {
    // Joined 15 Mar: March, April and May completed by 10 June.
    expect(monthlyAccrued(monthly, 2031, utc(2031, 3, 15), utc(2031, 6, 10))).toBe(4.5);
    expect(monthlyAccrued(monthly, 2030, utc(2031, 3, 15), utc(2031, 6, 10))).toBe(0);
  });

  it("is what openingEntitlement gives for MONTHLY types; ANNUAL is unchanged", () => {
    expect(openingEntitlement(monthly, 2031, utc(2020, 1, 1), utc(2031, 3, 5))).toBe(3);
    const annual = { ...monthly, accrualMode: "ANNUAL" };
    expect(openingEntitlement(annual, 2031, utc(2020, 1, 1), utc(2031, 3, 5))).toBe(12);
    expect(openingEntitlement({ ...annual, accrualMode: undefined }, 2031, utc(2031, 7, 15))).toBe(9); // Jul-Dec x 1.5
  });

  it("carries a full past year forward and only ever raises a stored row", () => {
    const opening = resolveOpeningBalance(monthly, 2032, utc(2020, 1, 1), new Map([[2031, { entitled: 4, carriedForward: 0, used: 1, pending: 0 }]]), 2031, utc(2032, 2, 10));
    expect(opening).toEqual({ entitled: 1.5, carriedForward: 3 });
    expect(syncedEntitled(monthly, 2031, utc(2020, 1, 1), 4, utc(2032, 1, 1))).toBe(12);
    expect(syncedEntitled(monthly, 2032, utc(2020, 1, 1), 5, utc(2032, 2, 1))).toBe(5);
    expect(syncedEntitled({ ...monthly, accrualMode: "ANNUAL" }, 2031, utc(2020, 1, 1), 4, utc(2032, 1, 1))).toBe(4);
  });
});

describe("chargeableLeaveDays (sandwich rule, G1)", () => {
  const fri = utc(2031, 3, 7), sat = utc(2031, 3, 8), mon = utc(2031, 3, 10), tue = utc(2031, 3, 11);
  it("charges working days only without the rule", () => {
    expect(chargeableLeaveDays([fri, sat, mon], {})).toBe(3);
    expect(chargeableLeaveDays([], { sandwichRule: true })).toBe(0);
  });
  it("charges the days between the first and last leave day with the rule", () => {
    expect(chargeableLeaveDays([fri, sat, mon, tue], { sandwichRule: true })).toBe(5);
    expect(chargeableLeaveDays([sat], { sandwichRule: true })).toBe(1);
  });
  it("keeps half days at 0.5", () => {
    expect(chargeableLeaveDays([fri], { isHalfDay: true, sandwichRule: true })).toBe(0.5);
  });
});

describe("lapsingDays (comp-off expiry, G2)", () => {
  it("lapses unused days of expired credits after pending days are reserved oldest first", () => {
    const credits = [
      { id: "a", remaining: 1, expired: true },
      { id: "b", remaining: 2, expired: true },
      { id: "c", remaining: 1, expired: false },
    ];
    expect(lapsingDays(credits, 0)).toEqual(new Map([["a", 1], ["b", 2]]));
    expect(lapsingDays(credits, 1.5)).toEqual(new Map([["b", 1.5]]));
    expect(lapsingDays(credits, 5).size).toBe(0);
    expect(lapsingDays([{ id: "a", remaining: 0, expired: true }], 0).size).toBe(0);
  });
});
