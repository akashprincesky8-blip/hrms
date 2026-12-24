import { describe, expect, it } from "vitest";
import {
  classifyWarning, humanize, lineLabel, parsePayslip, parseWarning, parseWarnings, redactForEmployee, summarizeRun, warningsFor,
} from "../src/lib/payslip-view";

// Shapes as the engine stores them (src/app/api/payroll/run/route.ts, src/lib/rules.ts).
const v1 = {
  grossEarnings: "26000.00",
  componentsJson: { lines: [
    { code: "BASIC", name: "Basic Salary", type: "EARNING", amount: 20000 },
    { code: "HRA", name: "House rent", type: "EARNING", amount: 6000 },
    { code: "PF", name: "Provident Fund (Employee)", type: "DEDUCTION", amount: 1800 },
    { code: "LOP", name: "Loss of Pay", type: "DEDUCTION", amount: 1000 },
  ] },
};

const v2 = {
  grossEarnings: 30000,
  componentsJson: {
    lines: [{ code: "BASIC", name: "Basic Salary", type: "EARNING", amount: 30000 }],
    cost: { monthly: 34000, annual: 408000, pf: 1800, esi: 0, fixed: 500, employerCost: 32300 },
    policyId: "pol-1",
  },
};

const v3 = {
  grossEarnings: 25000,
  componentsJson: {
    lines: [
      { code: "BASIC", name: "Basic Salary", type: "EARNING", amount: 15000 },
      { code: "LEAVE_ENC", name: "Leave encashment", type: "EARNING", amount: 10000 },
      { code: "PF", name: "Provident Fund (Employee)", type: "DEDUCTION", amount: 1800 },
      { code: "PT", name: "Professional Tax", type: "DEDUCTION", amount: 200 },
      { code: "BEN_ANHEALTH", name: "Health cover", type: "DEDUCTION", amount: 300 },
    ],
    statutory: {
      pfGrossWages: 15000, pfWages: 15000, epsWages: 15000, edliWages: 15000, pfEmployee: 1800,
      pfEmployerShare: 550.5, eps: 1249.5, edli: 75, adminCharges: 75,
      esiCovered: false, esiWages: 0, esiEmployee: 0, esiEmployer: null,
      ptGross: 15000, pt: 200, lwfWages: 15000, lwfEmployee: 12, lwfEmployer: 36, tds: 0,
      on: "2025-06-30", state: "MH",
      rateSource: { pf: "rule:r-pf v1", esi: "rule:r-esi v1", pt: "rule:r-pt v1", lwf: "rule:r-lwf v1", tds: "company settings", minWage: "not checked (rule:r-mw v1)" },
      minWage: { checked: false, source: "rule:r-mw v1", reason: "Employee has no industry, zone or skill category to match a minimum-wage row" },
    },
    cost: { monthly: 20000, annual: 240000, pf: 1800, esi: 0, fixed: 536, employerCost: 28336 },
    policyId: "pol-1",
    employerBenefits: [{ code: "BEN_ANHEALTH", name: "Health cover", enrolmentId: "en1", employee: 300, employer: 700, deducted: true }],
    warnings: [
      "Minimum wage not checked (rule:r-mw v1): Employee has no industry, zone or skill category to match a minimum-wage row",
      "No published old-regime income tax rule for FY 2025-26. Publish one under Statutory rules (Income tax) before computing tax under this regime. TDS used the company-settings estimate.",
      "Canteen of 900 not deducted: it does not fit in this month's pay; the entries stay unbilled",
    ],
    inputs: { employeeCode: "E2", basic: 15000, components: [] },
  },
};

describe("old payslips", () => {
  it("reads a v1 slip with only lines and records no employer data or CTC", () => {
    const view = parsePayslip(v1, "HR");
    expect(view.version).toBe(1);
    expect(view.earnings.map((l) => l.label)).toEqual(["Basic Salary", "House rent"]);
    expect(view.deductions.map((l) => l.code)).toEqual(["PF", "LOP"]);
    expect(view.gross).toBe(26000);
    expect(view.lop).toBe(1000);
    expect(view.employerRecorded).toBe(false);
    expect(view.employer).toEqual([]);
    expect(view.ctc).toBeNull();
    expect(view.warnings).toEqual([]);
    expect(view.statutory).toEqual([]);
  });

  it("tolerates null, empty and malformed componentsJson", () => {
    for (const componentsJson of [null, {}, { lines: null }, { lines: ["x", null, { amount: "abc" }] }, []]) {
      const view = parsePayslip({ grossEarnings: "0", componentsJson });
      expect(view.version).toBe(1);
      expect(view.ctc).toBeNull();
    }
    expect(parsePayslip({ componentsJson: { lines: [{ amount: "12.5", type: "earning" }] } }).earnings).toEqual([{ code: "LINE", label: "Line", type: "EARNING", amount: 12.5 }]);
  });

  it("uses the policy cost of a v2 slip for employer contributions", () => {
    const view = parsePayslip(v2);
    expect(view.version).toBe(2);
    expect(view.employer).toEqual([
      { code: "cost.pf", label: "Employer PF", amount: 1800 },
      { code: "cost.fixed", label: "Benefits and provisions", amount: 500 },
    ]);
    expect(view.employerTotal).toBe(2300);
    expect(view.ctc).toBe(32300); // equals the engine's cost.employerCost
    expect(view.scheduleCtc).toEqual({ monthly: 34000, annual: 408000 });
  });
});

describe("v3 payslips", () => {
  it("prefers the published-rule PF breakdown, adds LWF and benefits, and does not double count", () => {
    const view = parsePayslip(v3, "HR");
    expect(view.version).toBe(3);
    expect(view.employer.map((e) => [e.label, e.amount])).toEqual([
      ["Employer PF (EPF)", 550.5], ["Pension fund (EPS)", 1249.5], ["EDLI insurance", 75], ["PF admin charges", 75],
      ["Employer labour welfare fund", 36],
      ["Benefits and provisions", 500], // policy fixed 536 includes the 36 employer LWF
      ["Employer share · Health cover", 700],
    ]);
    expect(view.employerTotal).toBe(3186);
    expect(view.ctc).toBe(25000 + 3186);
  });

  it("splits statutory details into employee-visible wages and HR-only sources", () => {
    const hr = parsePayslip(v3, "HR");
    expect(hr.statutory.map((d) => d.label)).toEqual(expect.arrayContaining(["PF wages", "ESI covered", "State", "Rates as on"]));
    expect(hr.statutory.find((d) => d.code === "esiCovered")?.value).toBe("No");
    // Employee amounts are already deduction lines; employer amounts are in the employer list.
    expect(hr.statutory.some((d) => ["pfEmployee", "pt", "eps", "lwfEmployer"].includes(d.code))).toBe(false);
    expect(hr.statutoryInternal.find((d) => d.code === "rateSource.pf")).toEqual({ code: "rateSource.pf", label: "PF rates", value: "rule:r-pf v1" });
    expect(hr.statutoryInternal.find((d) => d.code === "minWage")?.value).toMatch(/^not checked: Employee has no industry/);
    const self = parsePayslip(v3, "EMPLOYEE");
    expect(self.statutoryInternal).toEqual([]);
    expect(self.statutory).toEqual(hr.statutory);
    expect(self.employer).toEqual(hr.employer);
  });

  it("classifies the engine's warning strings", () => {
    const hr = parsePayslip(v3, "HR");
    expect(hr.warnings.map((w) => [w.code, w.audience])).toEqual([
      ["MIN_WAGE_NOT_CHECKED", "HR"], ["TAX_RULE_MISSING", "HR"], ["CANTEEN_NOT_DEDUCTED", "EMPLOYEE"],
    ]);
    expect(classifyWarning("Health cover premium of 300 not deducted: it does not fit in this month's pay")).toBe("BENEFIT_NOT_DEDUCTED");
    expect(classifyWarning("Minimum wage shortfall of 812 against MH unskilled zone I")).toBe("MIN_WAGE_SHORTFALL");
    expect(classifyWarning("No published PT rule for KA; PT not applied")).toBe("PT_NOT_APPLIED");
    expect(classifyWarning("LWF not applied: no published rule for GJ")).toBe("LWF_NOT_APPLIED");
    expect(classifyWarning("Something entirely new")).toBe("OTHER");
  });
});

describe("unknown keys", () => {
  it("shows unknown lines, line types, statutory keys and employer entries with fallback labels", () => {
    const view = parsePayslip({ grossEarnings: 10000, componentsJson: {
      lines: [
        { code: "SUBSISTENCE", type: "EARNING", amount: 5000 },
        { code: "CANTEEN_ARREARS", name: "", type: "DEDUCTION", amount: 120 },
        { code: "NIGHT_SHIFT_BONUS", type: "EARNING", amount: 400 },
        { code: "FINE", name: "Fine (order DA-12)", type: "DEDUCTION", amount: 100 },
        { code: "MEMO_ITEM", name: "Memo", type: "INFO", amount: 1 },
        { code: "BONUS_PROVISION", type: "EMPLOYER", amount: 833 },
      ],
      statutory: { pfWages: 5000, bonusEligibleWages: 7000, rateSource: { bonus: "rule:b v2" } },
      employerContributions: [{ code: "NPS_EMPLOYER", amount: 250 }],
    } }, "HR");
    expect(view.earnings.map((l) => l.label)).toEqual(["Subsistence allowance (suspension)", "Night shift bonus"]);
    expect(view.deductions.map((l) => l.label)).toEqual(["Canteen arrears", "Fine (order DA-12)"]);
    expect(view.otherLines).toEqual([{ code: "MEMO_ITEM", label: "Memo", type: "INFO", amount: 1 }]);
    expect(view.employer.map((e) => [e.code, e.label, e.amount])).toEqual([["BONUS_PROVISION", "Bonus provision", 833], ["NPS_EMPLOYER", "Nps employer", 250]]);
    expect(view.statutoryInternal).toEqual(expect.arrayContaining([
      { code: "bonusEligibleWages", label: "Bonus eligible wages", value: "7000" },
      { code: "rateSource.bonus", label: "Bonus source", value: "rule:b v2" },
    ]));
  });

  it("labels unknown warning codes and keeps object warnings' code and audience", () => {
    expect(parseWarning({ code: "fine_capped", message: "Fine capped at 3% of wages", audience: "employee" }))
      .toEqual({ code: "FINE_CAPPED", label: "Fine capped", message: "Fine capped at 3% of wages", audience: "EMPLOYEE" });
    expect(parseWarning({ code: "MIN_WAGE_SHORTFALL", message: "Short by 812" })?.audience).toBe("HR");
    expect(parseWarning({ code: "ADVANCE_DEFERRED" })).toMatchObject({ message: "Advance recovery postponed", audience: "EMPLOYEE" });
    expect(parseWarning({ message: "Canteen of 50 not deducted", audience: "HR" })?.audience).toBe("HR");
    expect(parseWarning("") ).toBeNull();
    expect(parseWarning(42)).toBeNull();
    expect(parseWarnings("single string")).toHaveLength(1);
    expect(parseWarnings(undefined)).toEqual([]);
    expect(humanize("pfEmployerShare")).toBe("Pf employer share");
    expect(lineLabel("OT_PAY")).toBe("Overtime pay");
  });
});

describe("stage 6 engine output", () => {
  const slip = { grossEarnings: 18000, componentsJson: {
    lines: [
      { code: "BASIC", name: "Basic Salary", type: "EARNING", amount: 18000 },
      { code: "SUBSISTENCE", name: "Subsistence allowance: case DA-3 (4 days)", type: "EARNING", amount: 1384.62 },
      { code: "FINE", name: "Fine recovery: case DA-1", type: "DEDUCTION", amount: 150 },
      { code: "CANTEEN_ARREARS", name: "Canteen arrears (2025-04, 2025-05)", type: "DEDUCTION", amount: 640 },
    ],
    statutory: { pfWages: 15000, rateSource: { minWage: "rule:mw v2" },
      minWage: { checked: true, source: "rule:mw v2", state: "MH", industry: "ENGINEERING", zone: "I", skillCategory: "UNSKILLED", basis: "MONTHLY", notifiedRate: 14000, paidDays: 26, workingDaysPerMonth: 26, rateOfWages: 13000, required: 14000, earned: 13000, shortfall: 1000 } },
    minWage: { checked: true, required: 14000, earned: 13000, shortfall: 1000 },
    suspension: { days: ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05"], countsAsLop: true, cases: ["DA-3"], subsistence: [] },
    fineRecoveries: [{ caseId: "k1", caseNo: "DA-1", amount: 150, outstandingAfter: 350 }, { caseId: "k2", caseNo: "DA-2", amount: -200, outstandingAfter: 0 }],
    warnings: [
      "Below minimum wage: basic + DA 13000.00 for 26 paid day(s) against 14000.00 (14000.00 a month, ENGINEERING, I, UNSKILLED; rule:mw v2); shortfall 1000.00. Pay was not raised automatically.",
      "Fine of case DA-1: 350.00 outstanding; nothing recovered this month (the 3% fine cap is used up)",
      "Canteen arrears of 640 (2025-04) not deducted: they do not fit in this month's pay; the entries stay unbilled",
      "Minimum wage not checked: plant has no minimum-wage industry or zone (rule:mw v2)",
    ],
  } };

  it("renders the new lines and classifies the new warnings", () => {
    const hr = parsePayslip(slip, "HR");
    expect(hr.earnings.map((l) => l.code)).toEqual(["BASIC", "SUBSISTENCE"]);
    expect(hr.deductions.map((l) => l.label)).toEqual(["Fine recovery: case DA-1", "Canteen arrears (2025-04, 2025-05)"]);
    expect(hr.warnings.map((w) => w.code)).toEqual(["MIN_WAGE_SHORTFALL", "FINE_NOT_RECOVERED", "CANTEEN_NOT_DEDUCTED", "MIN_WAGE_NOT_CHECKED"]);
    expect(parsePayslip(slip, "EMPLOYEE").warnings.map((w) => w.code)).toEqual(["CANTEEN_NOT_DEDUCTED"]);
  });

  it("shows the minimum-wage check, suspension and fine recoveries to HR only", () => {
    const hr = parsePayslip(slip, "HR");
    expect(hr.statutoryInternal.find((d) => d.code === "minWage")?.value).toBe("checked (ENGINEERING / I / UNSKILLED) · required 14000 · earned 13000 · shortfall 1000");
    // The top-level minWage repeats statutory.minWage and is not listed twice.
    expect(hr.extras).toEqual([
      { code: "suspension", label: "Suspension", value: "4 days · case DA-3 · withheld as loss of pay" },
      { code: "fineRecoveries", label: "Fine recoveries", value: "case DA-1: 150 (outstanding 350) · case DA-2: refund 200" },
    ]);
    const self = parsePayslip(slip, "EMPLOYEE");
    expect(self.extras).toEqual([]);
    expect(self.statutoryInternal).toEqual([]);
    const noStat = parsePayslip({ grossEarnings: 1, componentsJson: { minWage: { checked: false, reason: "no category" }, somethingNew: { a: 1 } } }, "HR");
    expect(noStat.extras).toEqual([
      { code: "minWage", label: "Minimum wage check", value: "not checked: no category" },
      { code: "somethingNew", label: "Something new", value: "A: 1" },
    ]);
  });
});

describe("employee vs HR warning filter", () => {
  const mixed = [
    "Minimum wage not checked (rule:x v1): no category",
    { code: "STATUTORY_RULE_MISSING", message: "No published ESI rule" },
    "Health cover premium of 300 not deducted: it does not fit in this month's pay",
    { code: "NEW_KIND", message: "Unreviewed new warning" },
    { code: "SUBSISTENCE", message: "Paid at 50% for the first 90 days", audience: "ALL" },
  ];

  it("shows HR everything and the employee only employee-facing warnings", () => {
    const all = parseWarnings(mixed);
    expect(warningsFor(all, "HR")).toHaveLength(5);
    expect(warningsFor(all, "EMPLOYEE").map((w) => w.code)).toEqual(["BENEFIT_NOT_DEDUCTED", "SUBSISTENCE"]);
    expect(parsePayslip({ grossEarnings: 1, componentsJson: { warnings: mixed } }, "EMPLOYEE").warnings).toHaveLength(2);
  });

  it("redacts internal warnings from the employee API payload, leaving other keys alone", () => {
    const out = redactForEmployee({ lines: [], cost: { pf: 1 }, warnings: mixed }) as Record<string, unknown>;
    expect(out.warnings).toEqual([mixed[2], mixed[4]]);
    expect(out.cost).toEqual({ pf: 1 });
    const none = redactForEmployee({ lines: [], warnings: ["Minimum wage not checked (rule:x v1): no category"] }) as Record<string, unknown>;
    expect("warnings" in none).toBe(false);
    expect(redactForEmployee(null)).toBeNull();
    expect(redactForEmployee({ lines: [] })).toEqual({ lines: [] });
  });
});

describe("run summary", () => {
  it("counts slips with warnings by kind and totals employer contributions and CTC", () => {
    const slips = [
      { id: "a", employeeCode: "E1", ...v1 },
      { id: "b", employeeCode: "E2", ...v3 },
      { id: "c", employeeCode: "E3", ...v2 },
    ];
    const totals = {
      calculationVersion: 3, warningCount: 4,
      warnings: [
        "2 employee(s) outside this payroll have unbilled canteen entries for 2025-06; recover them in their settlement.",
        ...v3.componentsJson.warnings.map((w) => `E2: ${w}`),
      ],
    };
    const s = summarizeRun(slips, totals);
    expect(s).toMatchObject({ slips: 3, slipsWithWarnings: 1, warningCount: 3, recordedWarningCount: 4, calculationVersion: 3, slipsWithoutEmployerData: 1 });
    expect(s.byKind.map((k) => k.code).sort()).toEqual(["CANTEEN_NOT_DEDUCTED", "MIN_WAGE_NOT_CHECKED", "TAX_RULE_MISSING"]);
    expect(s.runWarnings.map((w) => w.message)).toEqual([totals.warnings[0]]);
    expect(s.gross).toBe(81000);
    expect(s.employerTotal).toBe(3186 + 2300);
    expect(s.ctc).toBe(28186 + 32300); // v1 slip excluded: no employer data
    expect(s.employer.find((e) => e.code === "benefits")).toEqual({ code: "benefits", label: "Employer share · benefits", amount: 700 });
    expect(summarizeRun(slips, totals, "EMPLOYEE")).toMatchObject({ slipsWithWarnings: 1, warningCount: 1, runWarnings: [] });
    expect(summarizeRun([], null)).toMatchObject({ slips: 0, recordedWarningCount: null, calculationVersion: null });
  });
});
