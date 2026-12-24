import { describe, expect, it } from "vitest";
import { allocateFines, DEFAULT_DISCIPLINE_POLICY, disciplinePolicySchema, readDisciplinePolicy, subsistenceFor, subsistencePercent, type FineCase, type SuspensionDay } from "../src/lib/discipline-pay";

const fine = (caseNo: string, outstanding: number, imposedOn = "2025-06-10"): FineCase => ({ caseId: `id-${caseNo}`, caseNo, employeeId: "e", fineAmount: outstanding, recovered: 0, outstanding, imposedOn });

describe("discipline policy", () => {
  it("has explicit, changeable defaults", () => {
    // fineMaxMonths defaults to 3 (audit M12); null = no limit.
    expect(DEFAULT_DISCIPLINE_POLICY).toEqual({ fineCapPercent: 3, fineMaxMonths: 3, suspensionSubsistence: { firstDays: 90, firstPercent: 50, laterPercent: 75 }, suspensionCountsAsLop: true });
    expect(disciplinePolicySchema.parse({ fineCapPercent: 2, suspensionSubsistence: { firstDays: 30 } })).toEqual({
      fineCapPercent: 2, fineMaxMonths: 3, suspensionSubsistence: { firstDays: 30, firstPercent: 50, laterPercent: 75 }, suspensionCountsAsLop: true,
    });
    expect(disciplinePolicySchema.safeParse({ fineCapPercent: 101 }).success).toBe(false);
    expect(disciplinePolicySchema.safeParse({ fineMaxMonths: 0 }).success).toBe(false);
    expect(disciplinePolicySchema.safeParse({ unknown: 1 }).success).toBe(false);
  });
  it("reads a stored policy and flags an invalid one", () => {
    expect(readDisciplinePolicy(null)).toEqual({ policy: DEFAULT_DISCIPLINE_POLICY, source: "default" });
    expect(readDisciplinePolicy({ fineMaxMonths: 3 })).toMatchObject({ policy: { fineMaxMonths: 3, fineCapPercent: 3 }, source: "settings" });
    expect(readDisciplinePolicy({ fineCapPercent: "x" })).toEqual({ policy: DEFAULT_DISCIPLINE_POLICY, source: "default (stored policy invalid)" });
  });
});

describe("subsistence allowance", () => {
  it("pays the first days at the first rate and later days at the later rate", () => {
    expect(subsistencePercent(90, DEFAULT_DISCIPLINE_POLICY)).toBe(50);
    expect(subsistencePercent(91, DEFAULT_DISCIPLINE_POLICY)).toBe(75);
    const days: SuspensionDay[] = [88, 89, 90, 91, 92].map((n, i) => ({ date: `2025-06-0${i + 1}`, caseId: "k", caseNo: "DC-1", dayOfSuspension: n }));
    // 3 days at 50% and 2 at 75% of 800 a day.
    expect(subsistenceFor(days, 800, DEFAULT_DISCIPLINE_POLICY)).toEqual([{ caseId: "k", caseNo: "DC-1", days: 5, firstRateDays: 3, laterRateDays: 2, amount: 2400 }]);
    expect(subsistenceFor([], 800, DEFAULT_DISCIPLINE_POLICY)).toEqual([]);
  });
});

describe("fine instalments", () => {
  const policy = DEFAULT_DISCIPLINE_POLICY;
  it("caps all fines of the wage period at the policy percent of wages, oldest first", () => {
    const out = allocateFines([fine("DC-1", 500), fine("DC-2", 300)], { month: "2025-06", wages: 20000, headroomPaise: 10_000_00, policy });
    // 3% of 20,000 = 600: DC-1 in full, 100 of DC-2.
    expect(out.recoveries).toEqual([
      { caseId: "id-DC-1", caseNo: "DC-1", amount: 500, outstandingAfter: 0 },
      { caseId: "id-DC-2", caseNo: "DC-2", amount: 100, outstandingAfter: 200 },
    ]);
    expect(out.warnings).toEqual([]);
    const next = allocateFines([fine("DC-3", 50)], { month: "2025-06", wages: 20000, headroomPaise: 10_000_00, policy: { ...policy, fineCapPercent: 0 } });
    expect(next.recoveries).toEqual([]);
    expect(next.warnings[0]).toMatch(/DC-3: 50\.00 outstanding; nothing recovered this month \(the 0% fine cap is used up\)/);
  });
  it("never takes more than the pay left", () => {
    const out = allocateFines([fine("DC-1", 500)], { month: "2025-06", wages: 20000, headroomPaise: 250_00, policy });
    expect(out.recoveries[0]).toMatchObject({ amount: 250, outstandingAfter: 250 });
    expect(allocateFines([fine("DC-1", 500)], { month: "2025-06", wages: 20000, headroomPaise: 0, policy }).warnings[0]).toMatch(/no pay left/);
  });
  it("stops after the recovery period when the policy sets one", () => {
    const limited = { ...policy, fineMaxMonths: 2 };
    expect(allocateFines([fine("DC-1", 500, "2025-06-10")], { month: "2025-07", wages: 20000, headroomPaise: 10_000_00, policy: limited }).recoveries).toHaveLength(1);
    const late = allocateFines([fine("DC-1", 500, "2025-06-10")], { month: "2025-08", wages: 20000, headroomPaise: 10_000_00, policy: limited });
    expect(late.recoveries).toEqual([]);
    expect(late.warnings[0]).toMatch(/recovery period of 2 month\(s\) from 2025-06-10 has ended/);
  });
});
