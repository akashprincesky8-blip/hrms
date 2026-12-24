import { describe, expect, it, vi } from "vitest";
import type { Prisma, StatutoryRule } from "@prisma/client";
vi.mock("@/lib/db", () => ({ db: {} }));
import { parsePayload, payrollGuardFor, type PfPayload } from "../src/lib/statutory-rules";
import { StatutoryBook, employeeStatutory } from "../src/lib/payroll/statutory";
import { resolvePfRates } from "../src/lib/statutory-files";
import {
  DEFAULT_PT_DEDUCTION_CAP, declarationBasis, payslipTaxableGross, professionalTaxAllowance, salaryDeductions, type TaxRuleSet,
} from "../src/lib/income-tax";
import { projectionMonths, tdsHook, type EmployeeTax } from "../src/lib/payroll/tax";
import { statutoryBonus, payslipBonusWages } from "../src/lib/settlement-bonus";
import { computeGratuity } from "../src/lib/gratuity";
import { gratuityPreview } from "../src/lib/settlement-gratuity";
import { exemptAmounts } from "../src/lib/settlement-tax";

// Arbitrary test numbers, not statutory values.
const pf: PfPayload = { employeeRate: 12, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15000, ceilingApplies: false };
const rule = (kind: string, payloadJson: unknown): StatutoryRule => ({
  id: `r-${kind}`, companyId: "c", kind, state: null, status: "PUBLISHED", version: 1, effectiveFrom: new Date("2020-01-01T00:00:00Z"), effectiveTo: null,
  payloadJson: payloadJson as Prisma.JsonValue, sourceRef: "Notification T-1 dated 2020-01-01", notes: null, supersedesId: null,
  createdById: "u", reviewedById: null, reviewedAt: null, publishedById: null, publishedAt: null, createdAt: new Date(), updatedAt: new Date(),
} as unknown as StatutoryRule);

describe("PF rule optional fields (needs-lead #15)", () => {
  it("accepts higherPensionAllowed and adminChargesMinimum and still rejects unknown keys", () => {
    expect(parsePayload("PF", { ...pf, higherPensionAllowed: true, adminChargesMinimum: 500 })).toMatchObject({ success: true, data: { higherPensionAllowed: true, adminChargesMinimum: 500 } });
    expect(parsePayload("PF", pf).success).toBe(true);
    expect(parsePayload("PF", { ...pf, adminChargesMinimum: -1 }).success).toBe(false);
    expect(parsePayload("PF", { ...pf, somethingElse: 1 }).success).toBe(false);
  });

  it("lets payroll take EPS above the ceiling for higher-pension members only when the published rule allows it", () => {
    const at = new Date("2026-05-31T00:00:00Z");
    const member = { pfApplicable: true, epsEligible: true, higherPensionOpted: true, dateOfBirth: new Date("1990-01-01T00:00:00Z") };
    const input = { state: null, gender: null, month: 5, baseSource: "company settings", esiContinuing: false, employee: member, monthStart: new Date("2026-05-01T00:00:00Z"), monthEnd: at };
    const allowed = employeeStatutory(new StatutoryBook([rule("PF", { ...pf, higherPensionAllowed: true })], at), input);
    expect(allowed.input.pfMember).toEqual({ pf: true, eps: "HIGHER" });
    const absent = employeeStatutory(new StatutoryBook([rule("PF", pf)], at), input);
    expect(absent.input.pfMember).toEqual({ pf: true, eps: "STANDARD" });
    expect(absent.warnings.join(" ")).toMatch(/does not allow EPS above the wage ceiling/);
  });

  it("carries the administrative-charges minimum into the ECR rates", () => {
    const withMin = resolvePfRates({ id: "r", version: 1, sourceRef: "N-1", payload: { ...pf, adminChargesMinimum: 500 } as PfPayload }, { pfEmployeeRate: 12, pfWageCeiling: 15000 });
    expect(withMin.rates.adminChargesMinimum).toBe(500);
    expect(resolvePfRates({ id: "r", version: 1, sourceRef: "N-1", payload: pf }, { pfEmployeeRate: 12, pfWageCeiling: 15000 }).rates.adminChargesMinimum).toBeNull();
  });
});

describe("publishing income-tax rules mid-year (H1)", () => {
  it("only a payroll run in progress blocks a TDS rule; other kinds keep the processed-month guard", () => {
    expect(payrollGuardFor("TDS")).toEqual({ statuses: ["PROCESSING"] });
    expect(payrollGuardFor("PF")).toEqual({});
    expect(payrollGuardFor("BONUS")).toEqual({});
  });
});

const NEW_RULES: TaxRuleSet = { regime: "NEW", slabs: [{ upto: 100_000, rate: 0 }, { upto: null, rate: 10 }], standardDeduction: 0, rebateLimit: 0, cessRate: 0, surchargeSlabs: [], sectionCaps: {}, source: "test rule" };
const OLD_RULES: TaxRuleSet = { ...NEW_RULES, regime: "OLD", sectionCaps: { "80C": 150_000 } };

describe("declaration basis (M13)", () => {
  const items = [{ section: "80C", declared: 100_000, verified: 60_000 }, { section: "80D", declared: 20_000, verified: null }];
  it("uses the declaration while it is submitted or verified", () => {
    expect(declarationBasis({ regime: "OLD", status: "SUBMITTED", itemsJson: items, previousEmployerJson: { income: 10, tds: 1 } })).toMatchObject({
      regime: "OLD", counts: true, items: [{ section: "80C", amount: 100_000 }, { section: "80D", amount: 20_000 }], previous: { income: 10, tds: 1 },
    });
    expect(declarationBasis({ regime: "OLD", status: "VERIFIED", itemsJson: items, previousEmployerJson: null }).items).toEqual([{ section: "80C", amount: 60_000 }, { section: "80D", amount: 0 }]);
  });
  it("keeps the last submitted regime after a reopen and counts only amounts verified earlier", () => {
    const reopened = declarationBasis({ regime: "NEW", status: "DRAFT", itemsJson: items, previousEmployerJson: { income: 10, tds: 1 } }, "OLD");
    expect(reopened).toMatchObject({ regime: "OLD", counts: false, items: [{ section: "80C", amount: 60_000 }], previous: null });
    expect(reopened.basis).toMatch(/regime of the last submitted declaration kept/);
  });
  it("defaults to the new regime when never submitted", () => {
    expect(declarationBasis({ regime: "OLD", status: "DRAFT", itemsJson: items, previousEmployerJson: null })).toMatchObject({ regime: "NEW", items: [] });
    expect(declarationBasis(null)).toMatchObject({ regime: "NEW", counts: false });
  });
});

describe("PT u/s 16(iii) and EPF under 80C (M14)", () => {
  it("adds employee PF to 80C before its limit, only where the rule allows 80C", () => {
    const old = salaryDeductions(OLD_RULES, { items: [{ section: "80C", amount: 100_000 }], employeePf: 70_000, professionalTax: 3_000 });
    expect(old.bySection["80C"]).toBe(150_000);
    expect(old.professionalTax).toBe(DEFAULT_PT_DEDUCTION_CAP);
    expect(old.total).toBe(152_500);
    const fresh = salaryDeductions(NEW_RULES, { items: [], employeePf: 70_000, professionalTax: 3_000 });
    expect(fresh).toMatchObject({ total: 0, professionalTax: 0 });
  });
  it("reads the professional tax cap from the rule when it states one", () => {
    expect(professionalTaxAllowance({ ...OLD_RULES, professionalTaxCap: 2_000 }, 2_400)).toBe(2_000);
    expect(professionalTaxAllowance({ ...OLD_RULES, professionalTaxCap: null }, 2_400)).toBe(0);
    expect(professionalTaxAllowance({ ...NEW_RULES, professionalTaxCap: 1_000 }, 2_400)).toBe(1_000);
    expect(professionalTaxAllowance(OLD_RULES, 1_800)).toBe(1_800);
    expect(parsePayload("TDS", { regime: "OLD", slabs: [{ upto: null, rate: 10 }], standardDeduction: 0, rebateLimit: 0, rebateMarginalRelief: false, cessRate: 0, professionalTaxCap: 2_000 }).success).toBe(true);
  });
});

describe("taxable salary on a payslip (L4)", () => {
  it("leaves out loss of pay, late and gate-pass deductions and fine refunds", () => {
    const slip = { grossEarnings: 50_500, componentsJson: { lines: [
      { code: "BASIC", type: "EARNING", amount: 50_000 }, { code: "FINE_REFUND", type: "EARNING", amount: 500 },
      { code: "LOP", type: "DEDUCTION", amount: 1_000 }, { code: "LATE", type: "DEDUCTION", amount: 200 }, { code: "GATE", type: "DEDUCTION", amount: 300 },
      { code: "PF", type: "DEDUCTION", amount: 1_800 },
    ] } };
    expect(payslipTaxableGross(slip)).toBe(48_500);
  });
});

const tax = (over: Partial<EmployeeTax> = {}): EmployeeTax => ({
  regime: "NEW", rules: NEW_RULES, engine: true, items: [], deductions: 0, previousEmployerIncome: 0, previousEmployerTds: 0,
  ytdGross: 0, ytdTds: 0, ytdPf: 0, ytdPt: 0, lastMonth: null, source: "test", warning: null, ...over,
});
const ctx = (taxableGross: number, extra: { pfEmployee?: number; professionalTax?: number } = {}) => ({ taxableGross, nonWageGross: 0, pfEmployee: extra.pfEmployee ?? 0, professionalTax: extra.professionalTax ?? 0 });

describe("leaver's TDS (M1)", () => {
  it("projects nothing after the leaving month", () => {
    expect(projectionMonths("2026-04", null)).toBe(12);
    expect(projectionMonths("2026-04", "2026-04")).toBe(1);
    expect(projectionMonths("2026-06", "2026-04")).toBe(1);
    expect(projectionMonths("2026-04", "2026-06")).toBe(3);
    expect(projectionMonths("2027-02", "2027-09")).toBe(2);
  });
  it("does not tax future wages of an employee leaving this month", () => {
    // Staying: 12 x 50,000 = 6,00,000 -> 10% above 1,00,000 = 50,000 / 12.
    expect(tdsHook(tax(), "2026-04", 50_000)(ctx(50_000))?.amount).toBe(4_167);
    // Leaving in April: only April's 50,000 -> no tax.
    expect(tdsHook(tax({ lastMonth: "2026-04" }), "2026-04", 50_000)(ctx(50_000))?.amount).toBe(0);
    // Leaving in June: 1,50,000 -> 5,000 over three months.
    expect(tdsHook(tax({ lastMonth: "2026-06" }), "2026-04", 50_000)(ctx(50_000))?.amount).toBe(1_667);
  });
});

describe("year-to-date engine with PF and PT (H2, M14)", () => {
  it("trues up a one-off earning once instead of annualising it", () => {
    // March: 11 months of 50,000 already paid with 45,833 deducted; a 1,20,000 bonus month.
    const hook = tdsHook(tax({ ytdGross: 550_000, ytdTds: 45_833 }), "2027-03", 50_000);
    expect(hook(ctx(170_000))?.amount).toBe(16_167); // (7,20,000 - 1,00,000) x 10% = 62,000 - 45,833
  });
  it("counts projected PF in 80C and PT in 16(iii) under the old regime", () => {
    const hook = tdsHook(tax({ regime: "OLD", rules: OLD_RULES }), "2026-04", 50_000);
    // 6,00,000 - PF 21,600 (80C) - PT 2,400 = 5,76,000 -> 47,600 / 12.
    expect(hook(ctx(50_000, { pfEmployee: 1_800, professionalTax: 200 }))?.amount).toBe(3_967);
  });
  it("keeps the built-in estimate only without tax rules", () => {
    expect(tdsHook(tax({ rules: null, engine: false }), "2026-04", 50_000)(ctx(50_000))).toBeNull();
  });
});

describe("statutory bonus calculator (M6)", () => {
  const payload = { minPercent: 8, maxPercent: 20, eligibilityWageCeiling: 21_000, calculationCeiling: 7_000, useMinimumWageIfHigher: false };
  it("computes the bonus range on capped bonus wages from the published rule only", () => {
    const months = Array.from({ length: 12 }, (_, i) => ({ month: `m${i}`, wages: 15_000 }));
    const r = statutoryBonus(payload, { monthlyWage: 15_000, months, source: "rule v1" });
    expect(r).toMatchObject({ eligible: true, bonusWages: 84_000, minimum: 6_720, maximum: 16_800 });
    expect(statutoryBonus(payload, { monthlyWage: 25_000, months, source: "rule v1" })).toMatchObject({ eligible: false, minimum: 0, maximum: 0 });
  });
  it("reads bonus wages from basic and DA lines, reduced for loss of pay", () => {
    const slip = { paidDays: 24, lopDays: 6, componentsJson: { lines: [
      { code: "BASIC", type: "EARNING", amount: 10_000 }, { code: "VDA", type: "EARNING", amount: 2_000 }, { code: "HRA", type: "EARNING", amount: 4_000 },
    ] } };
    expect(payslipBonusWages(slip)).toBe(9_600);
  });
});

describe("gratuity factors and DA (M5, M6)", () => {
  it("uses the factors of a published rule instead of the defaults", () => {
    const base = { dateOfJoining: new Date("2020-01-01T00:00:00Z"), dateOfLeaving: new Date("2023-12-31T00:00:00Z"), basicMonthly: 30_000 };
    expect(computeGratuity(base)).toMatchObject({ eligible: false });
    const r = computeGratuity({ ...base, minimumServiceYears: 3, daysPerYear: 30, divisor: 30, ceiling: 100_000, source: "rule v1" });
    expect(r).toMatchObject({ eligible: true, completedYears: 4, gross: 120_000, amount: 100_000, capped: true });
    expect(r.basis).toMatch(/factors: rule v1/);
    // Defaults unchanged: 15/26, five years, 20,00,000 ceiling.
    expect(computeGratuity({ ...base, dateOfLeaving: new Date("2027-12-31T00:00:00Z") })).toMatchObject({ eligible: true, gross: 138_461.54 });
  });

  it("counts VDA as dearness allowance and reads the published gratuity rule", async () => {
    const employee = { id: "e", employeeCode: "E", firstName: "T", lastName: "P", dateOfJoining: new Date("2015-01-01"), dateOfLeaving: new Date("2020-01-01"), baseSalary: 0, location: { state: "MH" } };
    const salary = { basicAmount: 20_000, effectiveFrom: new Date("2019-01-01"), structure: { componentsJson: [
      { code: "DA", name: "DA", type: "EARNING", calcType: "FIXED", value: 3_000 }, { code: "VDA", name: "VDA", type: "EARNING", calcType: "FIXED", value: 3_000 },
    ] } };
    const gratuityRule = { ...rule("GRATUITY", { ceilingAmount: 50_000, daysPerYear: 15, divisor: 26, minimumServiceYears: 5 }), state: "MH" };
    const findRules = vi.fn().mockResolvedValue([gratuityRule]);
    const tx = {
      employee: { findFirst: vi.fn().mockResolvedValue(employee) }, employeeSalary: { findUnique: vi.fn().mockResolvedValue(salary) },
      salaryRevision: { findFirst: vi.fn().mockResolvedValue(null) }, statutoryRule: { findMany: findRules },
    } as unknown as Prisma.TransactionClient;
    const result = await gratuityPreview("c", "E", tx);
    expect(result.dearnessAllowanceMonthly).toBe(6_000);
    // 26,000 x 15 / 26 x 5 = 75,000, capped by the rule at 50,000.
    expect(result).toMatchObject({ gross: 75_000, amount: 50_000, capped: true, ruleSource: "rule:r-GRATUITY v1" });
    expect(findRules).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ companyId: "c", kind: "GRATUITY" }) }));
  });
});

describe("settlement exemptions (H3)", () => {
  it("limits each exempt amount to the component it exempts", () => {
    expect(exemptAmounts({ gratuity: 1_000, leave: 300, inServiceEncashment: 200 }, { gratuity: 5_000, leave: 800 })).toEqual({ gratuity: 1_000, leave: 500 });
    expect(exemptAmounts({ gratuity: 1_000 }, {})).toEqual({ gratuity: 0, leave: 0 });
  });
});
