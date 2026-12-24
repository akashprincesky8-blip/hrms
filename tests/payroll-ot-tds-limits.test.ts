import { describe, expect, it } from "vitest";
import type { ApprovalRequest, StatutoryRule } from "@prisma/client";
import { annualIncomeTax, computePayroll, DEFAULT_OT_RULES, DEFAULT_PAYROLL_RULES, upgradePayrollRules, type PayrollInput, type TdsContext } from "../src/lib/rules";
import { payslipTaxableGross, NON_TAXABLE_LINES } from "../src/lib/income-tax";
import { StatutoryBook } from "../src/lib/payroll/statutory";
import { capOvertime, otExcessWarning, overtimeRate, quarterStart, statutoryRemaining, type OtRuleTerms } from "../src/lib/payroll/overtime";
import { DEFAULT_DISCIPLINE_POLICY, fineApprovalNotice } from "../src/lib/discipline-pay";
import { approverNoticeOf } from "../src/lib/disciplinary";
import { disciplinaryApprovalHandler } from "../src/lib/handlers/disciplinary";

// Payroll audit gaps: one taxable base for both TDS paths (late and gate-pass
// deductions out), published OT hour limits, OT rules in the statutory book,
// and the fine-cap notice for approvers.

const line = (r: ReturnType<typeof computePayroll>, code: string) => r.lines.find((l) => l.code === code)?.amount;
const round2 = (n: number) => Math.round(n * 100) / 100;

describe("TDS taxable base", () => {
  // High enough for income tax; 2 unpaid days, a late deduction and an unpaid gate pass.
  const input: PayrollInput = {
    basic: 150_000, gross: 150_000, components: [{ code: "GATE", name: "Unpaid gate pass", type: "DEDUCTION", calcType: "FIXED", value: 2_500 }],
    presentDays: 24, paidLeaveDays: 0, lopDays: 2, otMinutes: 0, otMultiplier: 2, lateDeduction: 1_200, rules: DEFAULT_PAYROLL_RULES,
  };

  it("passes the engine gross less LOP, LATE and GATE, the same as payslipTaxableGross of the slip", () => {
    let seen: TdsContext | null = null;
    const result = computePayroll({ ...input, tds: (ctx) => { seen = ctx; return { amount: 1000, source: "engine" }; } });
    const lop = line(result, "LOP")!;
    expect(lop).toBeGreaterThan(0);
    expect(line(result, "LATE")).toBe(1_200);
    expect(line(result, "GATE")).toBe(2_500);
    expect(seen!.taxableGross).toBe(round2(result.grossEarnings - lop - 1_200 - 2_500));
    expect(seen!.taxableGross).toBe(round2(payslipTaxableGross({ grossEarnings: result.grossEarnings, componentsJson: result as never })));
    expect(line(result, "TDS")).toBe(1000);
  });

  it("uses the same base for the built-in estimate when the engine does not answer", () => {
    let seen: TdsContext | null = null;
    const result = computePayroll({ ...input, tds: (ctx) => { seen = ctx; return null; } });
    const r = DEFAULT_PAYROLL_RULES;
    const expected = round2(annualIncomeTax(seen!.taxableGross * 12 - r.standardDeduction, upgradePayrollRules(r)) / 12);
    expect(expected).toBeGreaterThan(0);
    expect(line(result, "TDS")).toBe(expected);
    // Without the late and gate-pass deductions the estimate is higher.
    const plain = computePayroll({ ...input, components: [], lateDeduction: 0 });
    expect(line(plain, "TDS")!).toBeGreaterThan(expected);
    // Same estimate with or without a hook that declines.
    expect(line(computePayroll(input), "TDS")).toBe(expected);
  });

  it("keeps the deduction lines in their usual order after the statutory lines", () => {
    const codes = computePayroll(input).lines.filter((l) => l.type === "DEDUCTION").map((l) => l.code);
    expect(codes.slice(-3)).toEqual(["GATE", "LATE", "LOP"]);
    expect(codes.indexOf("TDS")).toBeLessThan(codes.indexOf("GATE"));
    expect(NON_TAXABLE_LINES).toEqual(["LOP", "LATE", "GATE", "FINE_REFUND"]);
  });
});

describe("published OT hour limits", () => {
  const caps = { dailyCapHours: DEFAULT_OT_RULES.dailyCapHours, weeklyCapHours: DEFAULT_OT_RULES.weeklyCapHours, monthlyCapHours: DEFAULT_OT_RULES.monthlyCapHours };
  // Test values, not legal limits.
  const rule: OtRuleTerms = { rateMultiplier: 2, maxHoursPerDay: 1.5, maxHoursPerWeek: 3, maxHoursPerQuarter: 10, source: "rule:r-ot v1" };
  const none = { day: 0, week: 0, month: 0, quarter: 0 };

  it("without a rule applies the company caps exactly as before", () => {
    expect(capOvertime(300, none, caps, null)).toEqual({ minutes: 240, companyMinutes: 240, excess: 0, limit: null });
    expect(capOvertime(120, { ...none, week: 14 * 60 - 30 }, caps, null).minutes).toBe(30);
    expect(capOvertime(120, { ...none, month: 50 * 60 }, caps, null).minutes).toBe(0);
    // The company daily cap is per request (usage earlier that day is not counted), as before.
    expect(capOvertime(120, { ...none, day: 600 }, caps, null).minutes).toBe(120);
  });

  it("takes the stricter of the company cap and each published limit", () => {
    expect(capOvertime(120, none, caps, rule)).toEqual({ minutes: 90, companyMinutes: 120, excess: 30, limit: "DAY" });
    expect(capOvertime(60, { ...none, day: 60 }, caps, rule)).toMatchObject({ minutes: 30, excess: 30, limit: "DAY" });
    expect(capOvertime(60, { ...none, week: 160 }, caps, rule)).toMatchObject({ minutes: 20, excess: 40, limit: "WEEK" });
    expect(capOvertime(60, { ...none, quarter: 590 }, caps, rule)).toMatchObject({ minutes: 10, excess: 50, limit: "QUARTER" });
    // A company cap stricter than the rule: no statutory excess.
    expect(capOvertime(60, { ...none, month: 50 * 60 - 15 }, caps, rule)).toEqual({ minutes: 15, companyMinutes: 15, excess: 0, limit: null });
    // Limits the rule leaves empty do not apply.
    expect(capOvertime(200, none, caps, { ...rule, maxHoursPerDay: null, maxHoursPerWeek: null })).toMatchObject({ minutes: 200, excess: 0, limit: null });
    expect(statutoryRemaining({ ...rule, maxHoursPerWeek: null }, { day: 100, week: 0, quarter: 0 })).toEqual({ DAY: 0, WEEK: null, QUARTER: 600 });
  });

  it("uses the rule rate as a minimum and calendar quarters", () => {
    expect(overtimeRate(1.5, rule)).toBe(2);
    expect(overtimeRate(3, rule)).toBe(3);
    expect(overtimeRate(1.5, null)).toBe(1.5);
    expect(quarterStart(new Date("2025-08-20T00:00:00Z")).toISOString().slice(0, 10)).toBe("2025-07-01");
    expect(quarterStart(new Date("2025-03-31T00:00:00Z")).toISOString().slice(0, 10)).toBe("2025-01-01");
    expect(quarterStart(new Date("2025-10-01T00:00:00Z")).toISOString().slice(0, 10)).toBe("2025-10-01");
  });

  it("names the rule and each limit in the payslip warning", () => {
    expect(otExcessWarning(rule, {})).toBeNull();
    expect(otExcessWarning(rule, { DAY: 30, QUARTER: 90 })).toBe(
      "Overtime of 2.00 h not paid as overtime: 0.50 h over the limit of 1.5 h a day; 1.50 h over the limit of 10 h a quarter under the published OT rule rule:r-ot v1. Review the approved overtime.",
    );
  });
});

describe("OT rules in the statutory book", () => {
  const ON = new Date("2025-06-30T00:00:00Z");
  const row = (id: string, state: string | null, payload: unknown) => ({
    id, companyId: "c", kind: "OT", state, status: "PUBLISHED", version: 1, effectiveFrom: new Date("2025-04-01T00:00:00Z"), effectiveTo: null, payloadJson: payload,
  }) as unknown as StatutoryRule;
  const central = { rateMultiplier: 2, maxHoursPerDay: null, maxHoursPerWeek: null, maxHoursPerQuarter: 50 };
  const mh = { rateMultiplier: 2.5, maxHoursPerDay: 2, maxHoursPerWeek: null, maxHoursPerQuarter: null };

  it("selects the state rule first, then the central one", () => {
    const book = new StatutoryBook([row("r-c", null, central), row("r-mh", "MH", mh)], ON);
    expect(book.overtime("MH")).toEqual({ ...mh, source: "rule:r-mh v1" });
    expect(book.overtime("GJ")).toEqual({ ...central, source: "rule:r-c v1" });
    expect(book.overtime(null)).toEqual({ ...central, source: "rule:r-c v1" });
    expect(new StatutoryBook([], ON).overtime("MH")).toBeNull();
  });

  it("refuses a published rule with invalid values", () => {
    const book = new StatutoryBook([row("r-bad", null, { rateMultiplier: 0.5, maxHoursPerDay: null, maxHoursPerWeek: null, maxHoursPerQuarter: null })], ON);
    expect(() => book.overtime(null)).toThrow(/invalid values/);
  });
});

describe("fine-cap notice for approvers", () => {
  const policy = DEFAULT_DISCIPLINE_POLICY;

  it("says how payroll recovers the fine without wage figures", () => {
    expect(fineApprovalNotice({ fineAmount: 300, monthlyWages: 10000, policy })).toBeNull();
    const over = fineApprovalNotice({ fineAmount: 600, monthlyWages: 10000, policy })!;
    expect(over).toMatch(/more than the 3% monthly fine cap/);
    expect(over).not.toMatch(/10000|300\.00|600/);
    const beyond = fineApprovalNotice({ fineAmount: 1500, monthlyWages: 10000, policy })!;
    expect(beyond).toMatch(/cannot recover all of it within the \d+-month recovery period/);
    expect(beyond).not.toMatch(/10000|900/);
  });

  it("is read from the approval and shown first in the inbox description", () => {
    const request = (stepsJson: unknown) => ({ id: "a", entityId: "case-1", stepsJson }) as unknown as ApprovalRequest;
    const steps = [{ level: 1, approverType: "ROLE", role: "ADMIN", userId: null, userIds: ["u"], slaHours: null }];
    expect(approverNoticeOf(request(steps))).toBeNull();
    expect(disciplinaryApprovalHandler.describe!(request(steps))).toMatch(/^Disciplinary action\. Review/);
    const noted = request([{ ...steps[0], approverNotice: "The fine is more than the 3% monthly fine cap." }]);
    expect(approverNoticeOf(noted)).toBe("The fine is more than the 3% monthly fine cap.");
    expect(disciplinaryApprovalHandler.describe!(noted)).toBe("Disciplinary action. The fine is more than the 3% monthly fine cap. Review the show-cause notice, the reply and the enquiry record at /disciplinary/case-1 before deciding.");
  });
});
