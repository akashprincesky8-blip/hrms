import { describe, expect, it } from "vitest";
import {
  annualIncomeTax,
  computePayroll,
  pfWages,
  upgradePayrollRules,
  DEFAULT_PAYROLL_RULES,
  type PayrollInput,
  type PayrollRules,
} from "../src/lib/rules";
import { employerCosts, resolveTerms } from "../src/lib/compensation";

const line = (r: ReturnType<typeof computePayroll>, code: string) => r.lines.find((l) => l.code === code)?.amount;

const base: PayrollInput = {
  basic: 10000,
  gross: 10000,
  components: [],
  presentDays: 26,
  paidLeaveDays: 0,
  lopDays: 0,
  otMinutes: 0,
  otMultiplier: 2,
  lateDeduction: 0,
  rules: DEFAULT_PAYROLL_RULES,
};

/** Monthly pay with only basic salary, so statutory gross = basic. */
const pay = (monthly: number, extra: Partial<PayrollInput> = {}) =>
  computePayroll({ ...base, basic: monthly, gross: monthly, ...extra });

describe("income tax (new regime, FY 2025-26)", () => {
  it("charges nothing up to the 87A rebate limit", () => {
    expect(annualIncomeTax(1_200_000, DEFAULT_PAYROLL_RULES)).toBe(0);
    expect(annualIncomeTax(400_000, DEFAULT_PAYROLL_RULES)).toBe(0);
  });

  it("applies marginal relief just above the rebate limit", () => {
    // Slab tax on 12.1L = 61,500 but relief caps it at the 10,000 above 12L, + 4% cess.
    expect(annualIncomeTax(1_210_000, DEFAULT_PAYROLL_RULES)).toBe(10_400);
  });

  it("uses every slab up to 30% and adds 4% cess", () => {
    // 0 + 20k + 40k + 60k + 80k + 1L + 30% of 6L (1.8L) = 4.8L; + 4% = 4,99,200
    expect(annualIncomeTax(3_000_000, DEFAULT_PAYROLL_RULES)).toBe(499_200);
  });

  it("deducts no TDS at 1 lakh a month (taxable 11.25 lakh)", () => {
    expect(line(pay(100_000), "TDS")).toBeUndefined();
  });

  it("deducts the full slab tax with cess at 3 lakh a month", () => {
    // taxable 36L - 75k = 35.25L → 3,00,000 + 30% × 11.25L = 6,37,500 × 1.04 / 12
    expect(line(pay(300_000), "TDS")).toBe(55_250);
  });

  it("moves stored legacy slabs to the current schedule but keeps custom ones", () => {
    const legacy = {
      ...DEFAULT_PAYROLL_RULES,
      tdsSlabs: [
        { upto: 400000, rate: 0 },
        { upto: 800000, rate: 5 },
        { upto: 1200000, rate: 10 },
        { upto: Number.MAX_SAFE_INTEGER, rate: 15 },
      ],
    } as Partial<PayrollRules> as PayrollRules;
    delete (legacy as Partial<PayrollRules>).tdsRebateLimit;
    delete (legacy as Partial<PayrollRules>).tdsCessRate;
    const upgraded = upgradePayrollRules(legacy);
    expect(upgraded.tdsSlabs.at(-1)?.rate).toBe(30);
    expect(upgraded.tdsRebateLimit).toBe(1_200_000);
    expect(upgraded.tdsCessRate).toBe(4);
    const custom = [{ upto: Number.MAX_SAFE_INTEGER, rate: 7 }];
    expect(upgradePayrollRules({ ...legacy, tdsSlabs: custom }).tdsSlabs).toEqual(custom);
  });
});

describe("PF wages", () => {
  const da = { code: "DA", name: "Dearness allowance", type: "EARNING" as const, calcType: "FIXED" as const, value: 5000 };

  it("includes dearness allowance", () => {
    expect(pfWages(8000, [da])).toBe(13000);
    const r = computePayroll({ ...base, basic: 8000, gross: 13000, components: [da] });
    expect(line(r, "PF")).toBe(1560);
  });

  it("still caps basic + DA at the wage ceiling and prorates for LOP", () => {
    expect(line(computePayroll({ ...base, basic: 14000, gross: 19000, components: [da] }), "PF")).toBe(1800);
    expect(line(computePayroll({ ...base, basic: 8000, gross: 13000, components: [da], lopDays: 13 }), "PF")).toBe(780);
  });
});

describe("ESI", () => {
  it("keeps cover when only overtime pushes gross over the ceiling", () => {
    // 20,500 gross + 4h OT at 2x ≈ 21,288 total; coverage is judged without OT.
    const r = pay(20_500, { otMinutes: 240, otBuckets: [{ minutes: 240, multiplier: 2 }] });
    expect(r.grossEarnings).toBeGreaterThan(21_000);
    // ESI shares are rounded up to the rupee, as ESIC (and the ESI return) do.
    expect(line(r, "ESI")).toBe(Math.ceil(Math.round(r.grossEarnings * 0.75) / 100));
  });

  it("drops ESI when wages without OT exceed the ceiling", () => {
    expect(line(pay(21_500), "ESI")).toBeUndefined();
  });
});

describe("professional tax", () => {
  it("picks the slab by monthly statutory gross", () => {
    expect(line(pay(11_000), "PT")).toBeUndefined();
    expect(line(pay(13_000), "PT")).toBe(150);
    expect(line(pay(40_000), "PT")).toBe(200);
  });
});

describe("compensation terms", () => {
  const terms = {
    state: "Maharashtra", category: "Skilled", source: "Notified minimum wages", eligibility: "All staff",
    minimum: 8000, pfEmployeeRate: 12, pfEmployerRate: 12, pfWageCeiling: 15000,
    esiEmployeeRate: 0.75, esiEmployerRate: 3.25, esiGrossCeiling: 21000,
    ptAnnualSlabs: [{ from: 0, to: 7500, monthly: 0 }, { from: 7500, to: 10000, monthly: 175 }, { from: 10000, to: 9999999, monthly: 200 }],
    insurance: 100, mediclaim: 0, food: 0, transport: 0, gratuityProvision: 0, welfareEmployee: 12, welfareEmployer: 36,
  };

  it("applies the reviewed rates; schedule LWF becomes a warning, not a monthly deduction", () => {
    const { rules, lwfWarning } = resolveTerms(terms, DEFAULT_PAYROLL_RULES, 10000);
    expect(rules.ptAnnualSlabs).toEqual(terms.ptAnnualSlabs);
    expect(rules.esiEmployeeRate).toBe(0.75);
    expect(lwfWarning).toMatch(/LWF not applied/);
    expect(resolveTerms({ ...terms, welfareEmployee: 0, welfareEmployer: 0 }, DEFAULT_PAYROLL_RULES, 10000).lwfWarning).toBeNull();
  });

  it("refuses basic below the reviewed minimum and malformed terms", () => {
    expect(() => resolveTerms(terms, DEFAULT_PAYROLL_RULES, 7000)).toThrow(/minimum/);
    expect(() => resolveTerms({ ...terms, pfEmployeeRate: 0 }, DEFAULT_PAYROLL_RULES, 10000)).toThrow(/Invalid/);
  });

  it("computes employer PF on basic + DA and ESI cover on the contracted gross", () => {
    const { t } = resolveTerms(terms, DEFAULT_PAYROLL_RULES, 10000);
    const cost = employerCosts(t, 13000, 20500, 13000, 21300);
    expect(cost.pf).toBe(1560);
    expect(cost.esi).toBe(693); // 3.25% of 21,300 = 692.25, rounded up; covered (contracted 20,500)
    expect(cost.fixed).toBe(136);
    // Coverage is decided on the contracted monthly gross, not on earned wages.
    expect(employerCosts(t, 13000, 20500, 13000, 21300).esi).toBe(693);
    expect(employerCosts(t, 13000, 21500, 13000, 20000).esi).toBe(0);
  });

  it("refuses a wage the PT schedule does not cover", () => {
    const { t } = resolveTerms({ ...terms, ptAnnualSlabs: [{ from: 0, to: 20000, monthly: 200 }] }, DEFAULT_PAYROLL_RULES, 10000);
    expect(() => employerCosts(t, 10000, 25000, 10000, 25000)).toThrow(/PT schedule/);
  });
});
