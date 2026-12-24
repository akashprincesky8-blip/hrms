import { describe, expect, it } from "vitest";
import type { StatutoryRule } from "@prisma/client";
import { computePayroll, DEFAULT_PAYROLL_RULES, maxDeductionPercent, pfWages, type PayrollInput, type StatutoryInput } from "../src/lib/rules";
import { employerCosts, policyTerms, resolveTerms } from "../src/lib/compensation";
import { assertStatutoryEnabled } from "../src/lib/payroll-inputs";
import { DEFAULT_ESI_CONTRIBUTION_PERIODS, earlierPeriodMonths, employeeStatutory, StatutoryBook } from "../src/lib/payroll/statutory";
import { buildPfEcr, resolvePfRates, type FilingSlip } from "../src/lib/statutory-files";
import { allocateFines, DEFAULT_DISCIPLINE_POLICY, disciplinePolicySchema, fineDecisionWarning, readDisciplinePolicy } from "../src/lib/discipline-pay";
import { rateOfWages } from "../src/lib/min-wage";

// Audit fixes in the payroll engine: rounding (M2, M3), ESI coverage (M4),
// VDA (M5), PT (M7), LWF (M8), deduction limit (M11), fines (M12), PF
// membership flags (M17), LOP costing (L1), ESI continuation (L3), admin
// charge minimum (L5).

const line = (r: ReturnType<typeof computePayroll>, code: string) => r.lines.find((l) => l.code === code)?.amount;
const base: PayrollInput = {
  basic: 10000, gross: 10000, components: [], presentDays: 26, paidLeaveDays: 0, lopDays: 0,
  otMinutes: 0, otMultiplier: 2, lateDeduction: 0, rules: DEFAULT_PAYROLL_RULES,
};
const pfRule = { employeeRate: 12, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15000, ceilingApplies: true, source: "rule:pf v1" };
const withPf = (extra: Partial<StatutoryInput> = {}): StatutoryInput => ({ baseSource: "company settings", pf: pfRule, ...extra });

const ON = new Date("2025-06-30T00:00:00Z");
const ruleRow = (id: string, kind: string, state: string | null, payload: unknown) => ({
  id, companyId: "c", kind, state, status: "PUBLISHED", version: 1, effectiveFrom: new Date("2025-04-01T00:00:00Z"), effectiveTo: null, payloadJson: payload,
}) as unknown as StatutoryRule;
const PF_PAYLOAD = { employeeRate: 12, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15000, ceilingApplies: false };
const PT_MH = { slabs: [{ gender: "ALL", from: 0, to: 10000, amount: 0, monthOverrides: [] }, { gender: "ALL", from: 10000, to: null, amount: 200, monthOverrides: [{ month: 2, amount: 300 }] }] };
const book = (rows: StatutoryRule[]) => new StatutoryBook(rows, ON);
const stat = (b: StatutoryBook, extra: Partial<Parameters<typeof employeeStatutory>[1]> = {}) =>
  employeeStatutory(b, { state: "MH", gender: "MALE", month: 6, baseSource: "company settings", esiContinuing: false, monthStart: new Date("2025-06-01T00:00:00Z"), monthEnd: ON, ...extra });

describe("M2 PF in whole rupees, as in the ECR", () => {
  it("rounds EE, EPS and the employer EPF share to rupees on rupee wages", () => {
    // PF wages 12,345.67 -> 12,346: EE 12% = 1481.52 -> 1482; EPS 8.33% = 1028.42 -> 1028; ER total 1482 -> EPF 454.
    const r = computePayroll({ ...base, basic: 12345.67, gross: 12345.67, statutory: withPf() });
    expect(line(r, "PF")).toBe(1482);
    expect(r.statutory).toMatchObject({ pfEmployee: 1482, eps: 1028, pfEmployerShare: 454 });
  });

  it("rounds the employee share without a published rule too", () => {
    expect(line(computePayroll({ ...base, basic: 12345.67, gross: 12345.67 }), "PF")).toBe(1482);
  });
});

describe("M3/M4/L3 ESI", () => {
  it("rounds employee and employer shares up to the next rupee", () => {
    const r = computePayroll({ ...base, basic: 15010, gross: 15010, statutory: withPf({ esi: { employeeRate: 0.75, employerRate: 3.25, grossCeiling: 21000, continuing: false, source: "rule:esi v1" } }) });
    expect(line(r, "ESI")).toBe(113); // 112.575
    expect(r.statutory?.esiEmployer).toBe(488); // 487.825
  });

  it("tests coverage on the contracted monthly gross, not wages after LOP", () => {
    // Contracted 21,500 is above the ceiling: LOP bringing earned wages under it does not create cover.
    expect(line(computePayroll({ ...base, basic: 21500, gross: 21500, lopDays: 5 }), "ESI")).toBeUndefined();
    // Contracted 20,800 is covered even with overtime on top.
    const r = computePayroll({ ...base, basic: 20800, gross: 20800, otMinutes: 600, otBuckets: [{ minutes: 600, multiplier: 2 }] });
    expect(r.grossEarnings).toBeGreaterThan(21000);
    expect(line(r, "ESI")).toBe(Math.ceil(Math.round(r.grossEarnings * 0.75) / 100));
  });

  it("keeps an employee covered earlier in the period under settings rates (no ESI rule)", () => {
    expect(line(computePayroll({ ...base, basic: 22000, gross: 22000, statutory: withPf({ esiContinuing: true }) }), "ESI")).toBe(165);
    expect(line(computePayroll({ ...base, basic: 22000, gross: 22000, statutory: withPf() }), "ESI")).toBeUndefined();
    expect(earlierPeriodMonths(DEFAULT_ESI_CONTRIBUTION_PERIODS, "2025-06")).toEqual(["2025-04", "2025-05"]);
    expect(earlierPeriodMonths(DEFAULT_ESI_CONTRIBUTION_PERIODS, "2026-01")).toEqual(["2025-10", "2025-11", "2025-12"]);
    const b = book([]);
    expect(stat(b, { esiContinuing: true }).input.esiContinuing).toBe(true);
  });

  it("employer cost follows the same coverage and rounding", () => {
    const { t } = resolveTerms({ ...TERMS }, DEFAULT_PAYROLL_RULES, 10000);
    expect(employerCosts(t, 10000, 22000, 10000, 22000, { esiContinuing: true }).esi).toBe(715);
    expect(employerCosts(t, 10000, 22000, 10000, 22000).esi).toBe(0);
    expect(employerCosts(t, 10000, 22000, 10000, 22000, { pfMember: false }).pf).toBe(0);
  });
});

describe("M5 VDA is dearness allowance", () => {
  it("counts VDA in PF wages and in the minimum-wage rate", () => {
    const vda = { code: "VDA", name: "Variable DA", type: "EARNING" as const, calcType: "FIXED" as const, value: 2000 };
    expect(pfWages(8000, [vda])).toBe(10000);
    expect(rateOfWages(8000, [vda])).toBe(10000);
    expect(line(computePayroll({ ...base, basic: 8000, gross: 10000, components: [vda] }), "PF")).toBe(1200);
  });
});

describe("M7 professional tax by plant state", () => {
  it("uses the state's published rule", () => {
    const s = stat(book([ruleRow("pt", "PT", "MH", PT_MH)]));
    expect(s.warnings).toEqual([]);
    expect(line(computePayroll({ ...base, basic: 15000, gross: 15000, statutory: s.input }), "PT")).toBe(200);
  });

  it("deducts nothing and warns when the plant's state has no published rule", () => {
    const s = stat(book([]));
    expect(s.warnings).toEqual([expect.stringMatching(/Professional tax not applied: no published PT rule for MH/)]);
    expect(s.employer.ptFromRule).toBe(true);
    const r = computePayroll({ ...base, basic: 15000, gross: 15000, statutory: s.input });
    expect(line(r, "PT")).toBeUndefined();
    expect(r.statutory?.rateSource.pt).toMatch(/not applied/);
  });

  it("keeps the settings slabs, with a warning, for a plant without a state", () => {
    const s = stat(book([]), { state: null });
    expect(s.warnings).toEqual([expect.stringMatching(/plant has no state/)]);
    expect(line(computePayroll({ ...base, basic: 15000, gross: 15000, statutory: s.input }), "PT")).toBe(150);
  });

  it("respects Employee.ptExempt", () => {
    const s = stat(book([ruleRow("pt", "PT", "MH", PT_MH)]), { employee: { ptExempt: true } });
    expect(line(computePayroll({ ...base, basic: 15000, gross: 15000, statutory: s.input }), "PT")).toBeUndefined();
  });

  it("allows an all-zero PT schedule in settings and compensation terms", () => {
    const zero = [{ from: 0, to: 9999999, monthly: 0 }];
    expect(() => assertStatutoryEnabled({ ...DEFAULT_PAYROLL_RULES, ptAnnualSlabs: zero })).not.toThrow();
    expect(policyTerms.safeParse({ ...TERMS, ptAnnualSlabs: zero }).success).toBe(true);
  });
});

describe("M8 LWF only under a published rule", () => {
  it("deducts the rule's amount in its deduction months only", () => {
    const lwf = { employeeAmount: 25, employerAmount: 75, frequency: "HALF_YEARLY", deductionMonths: [6, 12], wageCeiling: null };
    const june = stat(book([ruleRow("lwf", "LWF", "MH", lwf)]));
    expect(line(computePayroll({ ...base, statutory: june.input }), "LWF")).toBe(25);
    const july = stat(book([ruleRow("lwf", "LWF", "MH", lwf)]), { month: 7 });
    expect(line(computePayroll({ ...base, statutory: july.input }), "LWF")).toBeUndefined();
  });
});

describe("M11 deduction limit policy", () => {
  it("defaults to 50% and accepts a company value", () => {
    expect(maxDeductionPercent(DEFAULT_PAYROLL_RULES)).toBe(50);
    expect(maxDeductionPercent({ maxDeductionPercent: 75 })).toBe(75);
    expect(maxDeductionPercent({ maxDeductionPercent: 0 })).toBe(50);
  });
});

describe("M12 fines", () => {
  it("recovers a fine within 3 months by default; null means no limit", () => {
    expect(DEFAULT_DISCIPLINE_POLICY.fineMaxMonths).toBe(3);
    expect(readDisciplinePolicy({ fineCapPercent: 3 }).policy.fineMaxMonths).toBe(3);
    expect(disciplinePolicySchema.parse({ fineMaxMonths: null }).fineMaxMonths).toBeNull();
    const kase = { caseId: "k", caseNo: "DC-1", employeeId: "e", fineAmount: 900, recovered: 0, outstanding: 900, imposedOn: "2025-01-10" };
    expect(allocateFines([kase], { month: "2025-04", wages: 10000, headroomPaise: 100000, policy: DEFAULT_DISCIPLINE_POLICY })).toMatchObject({ recoveries: [], warnings: [expect.stringMatching(/recovery period of 3 month/)] });
    expect(allocateFines([kase], { month: "2025-04", wages: 10000, headroomPaise: 100000, policy: { ...DEFAULT_DISCIPLINE_POLICY, fineMaxMonths: null } }).recoveries).toHaveLength(1);
  });

  it("warns at decision time when a fine is above the cap of monthly wages", () => {
    expect(fineDecisionWarning({ fineAmount: 300, monthlyWages: 10000, policy: DEFAULT_DISCIPLINE_POLICY })).toBeNull();
    expect(fineDecisionWarning({ fineAmount: 600, monthlyWages: 10000, policy: DEFAULT_DISCIPLINE_POLICY })).toMatch(/more than 3% .* over 2 month/);
    expect(fineDecisionWarning({ fineAmount: 1500, monthlyWages: 10000, policy: DEFAULT_DISCIPLINE_POLICY })).toMatch(/at most 900.00 can be recovered/);
  });
});

describe("M17 PF membership flags", () => {
  const pfBook = () => book([ruleRow("pf", "PF", null, PF_PAYLOAD)]);

  it("pfApplicable false: no PF at all", () => {
    const s = stat(pfBook(), { employee: { pfApplicable: false } });
    const r = computePayroll({ ...base, statutory: s.input });
    expect(line(r, "PF")).toBeUndefined();
    expect(r.statutory).toMatchObject({ pfEmployee: 0, pfWages: 0, eps: 0, pfEmployerShare: 0, epsWages: 0 });
    expect(s.employer.pfMember).toBe(false);
  });

  it("epsEligible false: EPS 0 and the whole employer share to EPF", () => {
    const r = computePayroll({ ...base, statutory: stat(pfBook(), { employee: { epsEligible: false } }).input });
    expect(r.statutory).toMatchObject({ pfEmployee: 1200, eps: 0, pfEmployerShare: 1200, epsWages: 0 });
  });

  it("EPS is 0 from the month after the 58th birthday, as in the ECR", () => {
    const over = stat(pfBook(), { employee: { dateOfBirth: new Date("1967-05-10T00:00:00Z") } });
    expect(computePayroll({ ...base, statutory: over.input }).statutory).toMatchObject({ eps: 0, pfEmployerShare: 1200 });
    const turning = stat(pfBook(), { employee: { dateOfBirth: new Date("1967-06-10T00:00:00Z") } });
    expect(turning.warnings).toContainEqual(expect.stringMatching(/Turns 58 during this month/));
    expect(computePayroll({ ...base, statutory: turning.input }).statutory).toMatchObject({ eps: 833 });
  });

  it("higher pension only when the published PF rule allows it, else a warning", () => {
    const wage = { ...base, basic: 20000, gross: 20000 };
    const refused = stat(pfBook(), { employee: { higherPensionOpted: true } });
    expect(refused.warnings).toContainEqual(expect.stringMatching(/Higher pension opted but not applied/));
    expect(computePayroll({ ...wage, statutory: refused.input }).statutory).toMatchObject({ eps: 1250, epsWages: 15000 });
    // The PF rule schema has no higherPensionAllowed key yet: a book whose PF rule carries it.
    const real = pfBook();
    const permissive = { rule: (kind: string, state: string | null) => {
      const found = real.rule(kind as "PF", state);
      return found && kind === "PF" ? { ...found, payload: { ...found.payload, higherPensionAllowed: true } } : found;
    } } as unknown as StatutoryBook;
    const allowed = stat(permissive, { employee: { higherPensionOpted: true } });
    expect(allowed.warnings.filter((w) => /pension/i.test(w))).toEqual([]);
    expect(computePayroll({ ...wage, statutory: allowed.input }).statutory).toMatchObject({ eps: 1666, epsWages: 20000, pfEmployerShare: 734 });
  });

  it("the ECR gives EPS 0 for a member who is not EPS-eligible", () => {
    const slip: FilingSlip = {
      employee: { employeeCode: "E1", name: "One", uanNumber: "100000000001", dateOfBirth: new Date("1990-01-01T00:00:00Z"), dateOfJoining: new Date("2020-01-01T00:00:00Z"), epsEligible: false },
      grossEarnings: 10000, otPay: 0, lopDays: 0, lines: [{ code: "PF", amount: 1200 }], basic: 10000, components: [],
    };
    const ecr = buildPfEcr([slip], { month: "2025-06", workingDaysPerMonth: 26 }, resolvePfRates(null, DEFAULT_PAYROLL_RULES));
    expect(ecr.content).toBe("100000000001#~#One#~#10000#~#10000#~#0#~#10000#~#1200#~#0#~#1200#~#0#~#0\r\n");
  });
});

describe("L1 LOP costed from the unpaid share", () => {
  it("uses unpaid / expected x gross without rounding the days first", () => {
    // 1 of 27 expected days on a 26-day denominator: lopDays 0.96 (0.962962...).
    const r = computePayroll({ ...base, gross: 27000, basic: 27000, lopDays: 0.96, lopFraction: 1 / 27 });
    expect(line(r, "LOP")).toBe(1000);
    expect(line(computePayroll({ ...base, gross: 27000, basic: 27000, lopDays: 0.96 }), "LOP")).toBe(996.92);
  });
});

describe("L5 EPF admin charge minimum", () => {
  const slip: FilingSlip = {
    employee: { employeeCode: "E1", name: "One", uanNumber: "100000000001", dateOfBirth: new Date("1990-01-01T00:00:00Z"), dateOfJoining: new Date("2020-01-01T00:00:00Z") },
    grossEarnings: 10000, otPay: 0, lopDays: 0, lines: [{ code: "PF", amount: 1200 }], basic: 10000, components: [],
  };
  const ref = { id: "pf", version: 1, sourceRef: "notification" };
  it("applies a minimum from the PF rule payload when it has one", () => {
    const rates = resolvePfRates({ ...ref, payload: { ...PF_PAYLOAD, ceilingApplies: true, adminChargesMinimum: 500 } as never }, DEFAULT_PAYROLL_RULES);
    expect(buildPfEcr([slip], { month: "2025-06", workingDaysPerMonth: 26 }, rates).totals.adminCharges).toBe(500);
  });
  it("keeps the rate-only charge without one", () => {
    const rates = resolvePfRates({ ...ref, payload: { ...PF_PAYLOAD, ceilingApplies: true } }, DEFAULT_PAYROLL_RULES);
    expect(buildPfEcr([slip], { month: "2025-06", workingDaysPerMonth: 26 }, rates).totals.adminCharges).toBe(50);
  });
});

const TERMS = {
  state: "Maharashtra", category: "Skilled", source: "Notified minimum wages", eligibility: "All staff",
  minimum: 8000, pfEmployeeRate: 12, pfEmployerRate: 12, pfWageCeiling: 15000,
  esiEmployeeRate: 0.75, esiEmployerRate: 3.25, esiGrossCeiling: 21000,
  ptAnnualSlabs: [{ from: 0, to: 7500, monthly: 0 }, { from: 7500, to: 10000, monthly: 175 }, { from: 10000, to: 9999999, monthly: 200 }],
  insurance: 0, mediclaim: 0, food: 0, transport: 0, gratuityProvision: 0, welfareEmployee: 12, welfareEmployer: 36,
};
