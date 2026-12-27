import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
import {
  DEFAULT_ENCASHMENT_POLICY, DEFAULT_FNF_POLICY, computeEncashment, dayRateAmount, daysInMonth, encashmentLimitError, financialYear,
  missingOverrideReasons, monthlyWage, noticeDirection, readPolicies, resolveDivisor, type FnfComputed,
} from "../src/lib/encashment";
import type { SalaryComponent } from "../src/lib/rules";

const DA: SalaryComponent = { code: "DA", name: "Dearness allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 10 };
const HRA: SalaryComponent = { code: "HRA", name: "House rent", type: "EARNING", calcType: "FIXED", value: 5000 };
const PFD: SalaryComponent = { code: "CANTEEN", name: "Canteen", type: "DEDUCTION", calcType: "FIXED", value: 300 };

describe("encashment policy", () => {
  it("defaults to basic + DA over the payroll working days", () => {
    expect(DEFAULT_ENCASHMENT_POLICY).toEqual({ basis: "BASIC_DA", divisor: "WORKING_DAYS" });
    expect(DEFAULT_FNF_POLICY).toEqual({ noticeBasis: "GROSS", noticeDivisor: "CALENDAR_DAYS" });
    expect(readPolicies(null)).toEqual({ encashment: DEFAULT_ENCASHMENT_POLICY, fnf: DEFAULT_FNF_POLICY, workingDaysPerMonth: 26 });
  });

  it("reads the encashment and fnf keys from the stored payroll rules", () => {
    const p = readPolicies({ workingDaysPerMonth: 30, encashment: { basis: "GROSS", divisor: 30, maxDaysPerYear: 10, minBalanceAfter: 5 }, fnf: { noticeBasis: "BASIC" } });
    expect(p).toEqual({ workingDaysPerMonth: 30, encashment: { basis: "GROSS", divisor: 30, maxDaysPerYear: 10, minBalanceAfter: 5 }, fnf: { noticeBasis: "BASIC", noticeDivisor: "CALENDAR_DAYS" } });
  });

  it("falls back to the defaults for a malformed key", () => {
    expect(readPolicies({ encashment: { basis: "CTC" }, fnf: { noticeDivisor: 0 } })).toMatchObject({ encashment: DEFAULT_ENCASHMENT_POLICY, fnf: DEFAULT_FNF_POLICY });
  });
});

describe("wages and divisors", () => {
  it("computes basic, basic + DA and gross like payroll", () => {
    expect(monthlyWage("BASIC", 20000, [DA, HRA])).toBe(20000);
    expect(monthlyWage("BASIC_DA", 20000, [DA, HRA])).toBe(22000);
    expect(monthlyWage("GROSS", 20000, [DA, HRA, PFD])).toBe(27000); // basic added when no BASIC component
    expect(monthlyWage("GROSS", 20000, [{ code: "BASIC", name: "Basic", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 100 }, HRA])).toBe(25000);
  });

  it("resolves working, calendar and fixed divisors", () => {
    expect(resolveDivisor("WORKING_DAYS", 26, 31).value).toBe(26);
    expect(resolveDivisor("CALENDAR_DAYS", 26, 28).value).toBe(28);
    expect(resolveDivisor(30, 26, 31).value).toBe(30);
    expect(daysInMonth(new Date("2024-02-10"))).toBe(29);
    expect(daysInMonth(new Date("2026-12-31"))).toBe(31);
  });
});

describe("computeEncashment", () => {
  it("multiplies the wage by the days before dividing, rounding once to paise", () => {
    const r = computeEncashment({ basic: 20000, components: [DA], policy: DEFAULT_ENCASHMENT_POLICY, workingDaysPerMonth: 26, days: 5, monthDays: 31 });
    expect(r.ratePerDay).toBe(846.15); // 22000 / 26 = 846.1538
    expect(r.amount).toBe(4230.77); // 22000 x 5 / 26 = 4230.769
    expect(r.basisJson).toMatchObject({ basis: "BASIC_DA", wage: 22000, divisor: 26, divisorRule: "WORKING_DAYS", days: 5, ratePerDay: 846.15 });
    expect(r.basisJson.formula).toBe("basic + DA INR 22000.00 x 5 day(s) / 26 working days = INR 4230.77 (INR 846.15 a day)");
  });

  it("supports half days, gross and calendar divisors", () => {
    const r = computeEncashment({ basic: 20000, components: [DA, HRA], policy: { basis: "GROSS", divisor: "CALENDAR_DAYS" }, workingDaysPerMonth: 26, days: 2.5, monthDays: 30 });
    expect(r.ratePerDay).toBe(900);
    expect(r.amount).toBe(2250);
  });

  it("fails closed without a basic salary", () => {
    expect(() => dayRateAmount({ basic: 0, components: [], basis: "BASIC", divisor: 26, workingDaysPerMonth: 26, monthDays: 30, days: 1 })).toThrow(/basic salary/);
  });
});

describe("encashment limits", () => {
  const policy = { ...DEFAULT_ENCASHMENT_POLICY, maxDaysPerYear: 10, minBalanceAfter: 5 };
  it("allows a request within balance and policy", () => {
    expect(encashmentLimitError({ days: 5, available: 12, policy, encashedThisYear: 0 })).toBeNull();
  });
  it("refuses more than the balance, the minimum to keep, or the yearly cap", () => {
    expect(encashmentLimitError({ days: 13, available: 12, policy, encashedThisYear: 0 })).toMatch(/Only 12/);
    expect(encashmentLimitError({ days: 8, available: 12, policy, encashedThisYear: 0 })).toMatch(/At least 5 day\(s\) must remain.*up to 7/);
    expect(encashmentLimitError({ days: 4, available: 30, policy, encashedThisYear: 7 })).toMatch(/limited to 10/);
    expect(encashmentLimitError({ days: 0, available: 30, policy: DEFAULT_ENCASHMENT_POLICY, encashedThisYear: 0 })).toMatch(/Enter/);
  });
});

describe("helpers", () => {
  it("names the financial year", () => {
    expect(financialYear(new Date("2026-03-31"))).toBe("2025-26");
    expect(financialYear(new Date("2026-04-01"))).toBe("2026-27");
    expect(financialYear(new Date("2099-12-01"))).toBe("2099-00");
  });

  it("maps who owes notice pay", () => {
    expect(noticeDirection("RESIGNATION")).toBe("RECOVERY");
    expect(noticeDirection("ABSCONDING")).toBe("RECOVERY");
    expect(noticeDirection("TERMINATION")).toBe("PAYMENT");
    expect(noticeDirection("RETIREMENT")).toBe("NONE");
    expect(noticeDirection(null)).toBe("NONE");
  });

  it("asks for a reason only when a computed figure is changed", () => {
    const field = (amount: number | null) => ({ amount, working: "" });
    const computed = { fields: { salary: field(0), leave: { ...field(1000), lines: [] }, notice: field(null), noticePay: field(0), gratuity: field(5000) } } as unknown as FnfComputed;
    const entered = { salary: 0, leave: 1000, notice: 750, noticePay: 0, gratuity: 5000 };
    expect(missingOverrideReasons(computed, entered, {})).toEqual([]);
    expect(missingOverrideReasons(computed, { ...entered, leave: 900, gratuity: 0 }, {})).toEqual(["leave", "gratuity"]);
    expect(missingOverrideReasons(computed, { ...entered, leave: 900, gratuity: 0 }, { leave: "Two days were availed after relieving", gratuity: "Forfeited" })).toEqual([]);
  });
});
