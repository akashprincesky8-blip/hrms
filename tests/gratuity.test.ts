import { describe, expect, it } from "vitest";
import { computeGratuity, servicePeriod, GRATUITY_CEILING } from "../src/lib/gratuity";

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("statutory gratuity", () => {
  it("counts calendar-correct service", () => {
    const period = servicePeriod(d("2015-04-01"), d("2023-07-15"));
    expect(period).toMatchObject({ years: 8, months: 3, days: 15 });
    expect(period.eligible).toBe(true);
  });

  it("treats 4 years plus 240 days as five years and refuses less", () => {
    expect(servicePeriod(d("2018-01-01"), d("2022-09-05"), true).eligible).toBe(true);
    expect(servicePeriod(d("2018-01-01"), d("2022-01-01")).eligible).toBe(false);
  });

  it("requires opt-in for the 240-day interpretation", () => {
    expect(servicePeriod(d("2018-01-01"), d("2022-09-05")).eligible).toBe(false);
    expect(servicePeriod(d("2020-01-01"), d("2024-08-26"), true).eligible).toBe(false);
    expect(servicePeriod(d("2020-01-01"), d("2024-08-27"), true).eligible).toBe(true);
  });

  it("rounds only fractions exceeding six months and handles leap anniversaries", () => {
    expect(servicePeriod(d("2015-01-01"), d("2020-06-30")).completedYears).toBe(5);
    expect(servicePeriod(d("2015-01-01"), d("2020-07-01")).completedYears).toBe(6);
    expect(servicePeriod(d("2015-01-01"), d("2020-08-01")).completedYears).toBe(6);
    expect(servicePeriod(d("2020-02-29"), d("2025-02-27")).eligible).toBe(false);
    expect(servicePeriod(d("2020-02-29"), d("2025-02-28")).eligible).toBe(true);
  });

  it("counts the last working day as served", () => {
    expect(servicePeriod(d("2020-01-01"), d("2024-12-31"))).toMatchObject({ years: 5, months: 0, days: 0, eligible: true });
    expect(servicePeriod(d("2020-01-01"), d("2024-12-30")).eligible).toBe(false);
  });

  it("computes 15/26 of monthly wages per completed year", () => {
    const result = computeGratuity({ dateOfJoining: d("2015-04-01"), dateOfLeaving: d("2023-07-15"), basicMonthly: 26_000 });
    // 26000 × 15 / 26 = 15,000 per year × 8 completed years.
    expect(result.eligible).toBe(true);
    expect(result.amount).toBe(120_000);
    expect(result.completedYears).toBe(8);
    expect(result.capped).toBe(false);
    expect(result.basis).toContain("completed years");
  });

  it("applies the statutory ceiling and says so", () => {
    const result = computeGratuity({ dateOfJoining: d("2000-01-01"), dateOfLeaving: d("2024-01-01"), basicMonthly: 200_000 });
    expect(result.gross).toBeGreaterThan(GRATUITY_CEILING);
    expect(result.amount).toBe(GRATUITY_CEILING);
    expect(result.capped).toBe(true);
    expect(result.reason).toContain("ceiling");
  });

  it("includes dearness allowance in wages", () => {
    const withDa = computeGratuity({ dateOfJoining: d("2015-04-01"), dateOfLeaving: d("2023-07-15"), basicMonthly: 20_000, dearnessAllowanceMonthly: 6_000 });
    expect(withDa.amount).toBe(120_000);
  });

  it("returns a zero amount with a reason when ineligible or unverified", () => {
    expect(computeGratuity({ dateOfJoining: d("2020-01-01"), dateOfLeaving: d("2022-01-01"), basicMonthly: 30_000 })).toMatchObject({ eligible: false, amount: 0 });
    expect(computeGratuity({ dateOfJoining: d("2010-01-01"), dateOfLeaving: d("2020-01-01"), basicMonthly: 0 })).toMatchObject({ eligible: true, amount: 0 });
    expect(computeGratuity({ dateOfJoining: d("2020-01-01"), dateOfLeaving: d("2019-01-01"), basicMonthly: 1000 }).reason).toBeTruthy();
  });
});
