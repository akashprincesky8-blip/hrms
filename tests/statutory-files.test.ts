import { describe, expect, it } from "vitest";
import {
  ECR_SEPARATOR, ESI_HEADERS, birthdayAt, buildEsiReturn, buildLwfReturn, buildPfEcr, buildPtReturn, earnedGross,
  employmentDays, exitReasonCode, findPtSlab, lineAmount, paidCalendarDays, resolveEsiRates, resolvePfRates, resolvePtSlabs,
  rupees, slipState, stateFromPlantToday, toFilingSlip, type FilingEmployee, type FilingSlip,
} from "../src/lib/statutory-files";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { professionalTax, type PtPayload } from "../src/lib/statutory-rules";

// Test numbers chosen to make arithmetic visible; not a statement of legal rates.
const MONTH = "2030-04"; // 30 days
const ctx = { month: MONTH, workingDaysPerMonth: 26 };
const pfRule = { id: "r-pf", version: 2, sourceRef: "Notification T-1", payload: { employeeRate: 12, employerRate: 12, epsRate: 8.33, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 15000, ceilingApplies: true } };
const esiRule = { id: "r-esi", version: 1, sourceRef: "Notification T-2", payload: { employeeRate: 0.75, employerRate: 3.25, grossCeiling: 21000, contributionPeriods: [{ fromMonth: 4, toMonth: 9 }, { fromMonth: 10, toMonth: 3 }] } };

function emp(over: Partial<FilingEmployee> = {}): FilingEmployee {
  return { employeeCode: "E1", name: "Asha Rao", uanNumber: "100200300400", esiNumber: "1122334455", gender: "FEMALE", dateOfBirth: new Date("1990-05-01T00:00:00Z"), dateOfJoining: new Date("2020-01-01T00:00:00Z"), dateOfLeaving: null, state: "MH", ...over };
}
function slip(over: Partial<FilingSlip> = {}, employee: Partial<FilingEmployee> = {}): FilingSlip {
  return {
    employee: emp(employee), grossEarnings: 20000, otPay: 0, lopDays: 0, basic: 10000, components: [],
    lines: [{ code: "BASIC", amount: 10000 }, { code: "PF", amount: 1200 }, { code: "ESI", amount: 150 }, { code: "PT", amount: 200 }],
    statutory: null, cost: null, ...over,
  };
}
const fields = (content: string, row = 0) => content.trimEnd().split("\r\n")[row].split(ECR_SEPARATOR);
const csvRows = (content: string) => content.replace(/^\uFEFF/, "").trimEnd().split("\r\n").map((l) => l.split(",").map((c) => c.replace(/^"|"$/g, "").replace(/""/g, '"')));

describe("shared helpers", () => {
  it("rounds to whole rupees half away from zero", () => {
    expect(rupees(1249.5)).toBe(1250);
    expect(rupees(1249.49)).toBe(1249);
    expect(rupees(-2.5)).toBe(-3);
  });
  it("sums lines by code and computes earned gross net of LOP and leave encashment", () => {
    const s = slip({ grossEarnings: 30000, lines: [{ code: "LOP", amount: 1000 }, { code: "LOP", amount: 500 }, { code: "LEAVE_ENC", amount: 2000 }] });
    expect(lineAmount(s.lines, "LOP")).toBe(1500);
    expect(lineAmount(s.lines, "PF")).toBe(0);
    expect(earnedGross(s)).toBe(26500);
  });
  it("leaves a fine refund out of earned gross", () => {
    const s = slip({ grossEarnings: 30300, lines: [{ code: "FINE_REFUND", amount: 300 }] });
    expect(earnedGross(s)).toBe(30000);
  });
  it("counts employed days for joiners and leavers", () => {
    expect(employmentDays(emp(), MONTH)).toBe(30);
    expect(employmentDays(emp({ dateOfJoining: new Date("2030-04-16T00:00:00Z") }), MONTH)).toBe(15);
    expect(employmentDays(emp({ dateOfLeaving: new Date("2030-04-10T00:00:00Z") }), MONTH)).toBe(10);
    expect(employmentDays(emp({ dateOfLeaving: new Date("2030-03-31T00:00:00Z") }), MONTH)).toBe(0);
  });
  it("converts payroll LOP days on the working-day denominator into calendar paid and NCP days", () => {
    expect(paidCalendarDays(slip(), ctx)).toEqual({ paid: 30, ncp: 0, employed: 30 });
    expect(paidCalendarDays(slip({ lopDays: 2.6 }), ctx)).toEqual({ paid: 27, ncp: 3, employed: 30 });
    // Joiner on the 16th: payroll counts the first half of the month as LOP.
    const joiner = slip({ lopDays: 13 }, { dateOfJoining: new Date("2030-04-16T00:00:00Z") });
    expect(paidCalendarDays(joiner, ctx)).toEqual({ paid: 15, ncp: 0, employed: 15 });
    expect(paidCalendarDays(slip({ lopDays: 26 }), ctx).paid).toBe(0);
    expect(paidCalendarDays(slip({ lopDays: 40 }), ctx).paid).toBe(0);
  });
  it("finds the 58th birthday", () => {
    expect(new Date(birthdayAt(new Date("1972-04-15T00:00:00Z"), 58)!).toISOString().slice(0, 10)).toBe("2030-04-15");
    expect(birthdayAt(null, 58)).toBeNull();
  });
  it("adapts a stored payslip", () => {
    const s = toFilingSlip({ grossEarnings: "1500.50", otPay: { toString: () => "10" }, lopDays: "1", componentsJson: { lines: [{ code: "PF", amount: 12 }, { amount: 4 }], inputs: { basic: 100, components: [{ code: "DA", name: "DA", type: "EARNING", calcType: "FIXED", value: 5 }] }, statutory: { state: "KA" }, cost: { esi: 3 } } }, emp());
    expect(s).toMatchObject({ grossEarnings: 1500.5, otPay: 10, lopDays: 1, basic: 100, lines: [{ code: "PF", amount: 12 }], statutory: { state: "KA" }, cost: { esi: 3 } });
    expect(s.components).toHaveLength(1);
    expect(toFilingSlip({ grossEarnings: 0, otPay: 0, lopDays: 0, componentsJson: null }, emp())).toMatchObject({ lines: [], components: [], statutory: null, cost: null });
  });
  it("takes the state payroll recorded, else the current plant state", () => {
    expect(slipState(slip({ statutory: { state: "ka" } }))).toBe("KA");
    expect(stateFromPlantToday(slip({ statutory: { state: "ka" } }))).toBe(false);
    // Calculated while the plant had no state (audit C07): the plant's state today, flagged.
    expect(slipState(slip({ statutory: { state: null } }))).toBe("MH");
    expect(stateFromPlantToday(slip({ statutory: { state: null } }))).toBe(true);
    expect(slipState(slip({ statutory: { state: null } }, { state: null }))).toBeNull();
    expect(slipState(slip())).toBe("MH");
  });
  it("takes NCP and ESI paid days from the unpaid days payroll stored (audit C03)", () => {
    // November 2026: 30 days, 25 working days, payroll denominator 26.
    const nov = { month: "2026-11", workingDaysPerMonth: 26 };
    const joined = { dateOfJoining: new Date("2024-01-01T00:00:00Z") };
    // 3 unpaid working days: LOP 3 x 26/25 = 3.12 used to give 4 NCP days; it is 3.
    expect(paidCalendarDays(slip({ lopDays: 3.12, unpaidDays: 3 }, joined), nov)).toEqual({ paid: 27, ncp: 3, employed: 30 });
    expect(paidCalendarDays(slip({ lopDays: 3.12 }, joined), nov)).toEqual({ paid: 26, ncp: 4, employed: 30 }); // old payslips: proration
    // 5 unpaid days: ESI days paid 25.
    expect(paidCalendarDays(slip({ lopDays: 5.2, unpaidDays: 5 }, joined), nov).paid).toBe(25);
    // Never more NCP days than days employed.
    const leaver = slip({ lopDays: 20, unpaidDays: 12 }, { ...joined, dateOfLeaving: new Date("2026-11-10T00:00:00Z") });
    expect(paidCalendarDays(leaver, nov)).toEqual({ paid: 0, ncp: 10, employed: 10 });
    // Read from componentsJson.inputs.unpaidDays.
    const stored = toFilingSlip({ grossEarnings: 1, otPay: 0, lopDays: 3.12, componentsJson: { inputs: { unpaidDays: 3 } } }, emp(joined));
    expect(stored.unpaidDays).toBe(3);
    expect(toFilingSlip({ grossEarnings: 1, otPay: 0, lopDays: 0, componentsJson: {} }, emp()).unpaidDays).toBeNull();
  });
});

describe("PF rates", () => {
  it("uses the published rule", () => {
    const r = resolvePfRates(pfRule, DEFAULT_PAYROLL_RULES);
    expect(r.rates).toMatchObject({ employerRate: 12, epsRate: 8.33, edliRate: 0.5 });
    expect(r.source).toMatchObject({ source: "STATUTORY_RULE", ruleId: "r-pf", ruleVersion: 2 });
    expect(r.assumptions).toEqual([]);
  });
  it("falls back to company payroll rules and states the assumptions", () => {
    const r = resolvePfRates(null, { pfEmployeeRate: 10, pfWageCeiling: 9000 });
    expect(r.rates).toMatchObject({ employeeRate: 10, employerRate: 10, epsRate: 8.33, wageCeiling: 9000, edliRate: null });
    expect(r.source.source).toBe("PAYROLL_RULES");
    expect(r.assumptions.join(" ")).toMatch(/Employer contribution assumed/);
  });
});

describe("PF ECR 2.0", () => {
  const pf = resolvePfRates(pfRule, DEFAULT_PAYROLL_RULES);

  it("writes eleven #~#-separated fields in ECR order, whole rupees, CRLF lines", () => {
    const out = buildPfEcr([slip({ basic: 10000 })], ctx, pf);
    expect(out.errors).toEqual([]);
    expect(out.fileName).toBe("ECR_2030-04.txt");
    expect(out.content.endsWith("\r\n")).toBe(true);
    // EPF 10000; EPS 8.33% = 833; employer 12% = 1200; diff 367.
    expect(fields(out.content)).toEqual(["100200300400", "Asha Rao", "20000", "10000", "10000", "10000", "1200", "833", "367", "0", "0"]);
    expect(out.totals).toMatchObject({ members: 1, epfContribution: 1200, epsContribution: 833, epfEpsDifference: 367, employerContribution: 1200, edliCharges: 50, adminCharges: 50 });
    expect(out.totals.rateSource.source).toBe("STATUTORY_RULE");
    expect(out.totals.rounding).toMatch(/whole rupees/);
  });

  it("caps EPS and EDLI wages at the ceiling and uses stored statutory wages", () => {
    const s = slip({ basic: 40000, grossEarnings: 60000, lines: [{ code: "PF", amount: 1800 }], statutory: { pfGrossWages: 40000, pfWages: 15000, epsWages: 15000, edliWages: 15000 } });
    const f = fields(buildPfEcr([s], ctx, pf).content);
    expect(f.slice(2, 9)).toEqual(["60000", "15000", "15000", "15000", "1800", "1250", "550"]);
  });

  it("uses uncapped EPF wages when the rule does not restrict contributions to the ceiling", () => {
    const open = resolvePfRates({ ...pfRule, payload: { ...pfRule.payload, ceilingApplies: false } }, DEFAULT_PAYROLL_RULES);
    const s = slip({ basic: 20000, grossEarnings: 30000, lines: [{ code: "PF", amount: 2400 }] });
    const f = fields(buildPfEcr([s], ctx, open).content);
    // EPF 20000, EPS capped 15000 → 1249.5 → 1250; ER 2400; diff 1150.
    expect(f.slice(3, 9)).toEqual(["20000", "15000", "15000", "2400", "1250", "1150"]);
  });

  it("prorates EPF wages for LOP when payroll did not store them and reports NCP days", () => {
    const s = slip({ basic: 13000, lopDays: 2.6, grossEarnings: 13000, lines: [{ code: "LOP", amount: 1300 }, { code: "PF", amount: 1404 }] });
    const f = fields(buildPfEcr([s], ctx, pf).content);
    expect(f[2]).toBe("11700");
    expect(f[3]).toBe("11700");
    expect(f[9]).toBe("3");
  });

  it("includes DA in PF wages", () => {
    const s = slip({ basic: 8000, components: [{ code: "DA", name: "DA", type: "EARNING", calcType: "FIXED", value: 2000 }], lines: [{ code: "PF", amount: 1200 }] });
    expect(fields(buildPfEcr([s], ctx, pf).content)[3]).toBe("10000");
  });

  it("lists members without UAN or with a malformed / duplicate UAN as blocking errors", () => {
    const out = buildPfEcr([
      slip({}, { employeeCode: "E1", uanNumber: null }),
      slip({}, { employeeCode: "E2", uanNumber: "12345" }),
      slip({}, { employeeCode: "E3", uanNumber: "100200300400" }),
      slip({}, { employeeCode: "E4", uanNumber: "1002 0030 0400" }),
    ], ctx, pf);
    expect(out.rowCount).toBe(1);
    const blocking = out.errors.filter((e) => e.blocking);
    expect(blocking.map((e) => e.employeeCode)).toEqual(["E1", "E2", "E4"]);
    expect(blocking[0].message).toMatch(/no UAN/);
    expect(blocking[2].message).toMatch(/Same UAN as employee E3/);
    // Messages never echo the UAN itself.
    expect(JSON.stringify(out.errors)).not.toContain("100200300400");
  });

  it("includes only employees with a PF deduction line", () => {
    const out = buildPfEcr([slip(), slip({ lines: [{ code: "BASIC", amount: 50000 }] }, { employeeCode: "E9", uanNumber: null })], ctx, pf);
    expect(out.rowCount).toBe(1);
    expect(out.errors).toEqual([]);
    expect(out.totals.skippedWithoutPf).toBe(1);
  });

  it("puts the whole employer share in EPF for a member past 58 and warns in the birthday month", () => {
    const old = buildPfEcr([slip({}, { dateOfBirth: new Date("1970-01-10T00:00:00Z") })], ctx, pf);
    expect(fields(old.content).slice(4, 9)).toEqual(["0", "10000", "1200", "0", "1200"]);
    const turning = buildPfEcr([slip({}, { dateOfBirth: new Date("1972-04-15T00:00:00Z") })], ctx, pf);
    expect(fields(turning.content)[7]).toBe("833");
    expect(turning.errors[0]).toMatchObject({ blocking: false });
    expect(turning.errors[0].message).toMatch(/Turns 58/);
    const unknown = buildPfEcr([slip({}, { dateOfBirth: null })], ctx, pf);
    expect(unknown.errors[0].message).toMatch(/No date of birth/);
  });

  it("warns when the deducted PF differs from the rate, and reports what was deducted", () => {
    const out = buildPfEcr([slip({ lines: [{ code: "PF", amount: 900 }] })], ctx, pf);
    expect(fields(out.content)[6]).toBe("900");
    expect(out.errors[0]).toMatchObject({ blocking: false });
    expect(out.errors[0].message).toMatch(/differs/);
  });

  it("warns when payroll's stored employer PF disagrees with the file", () => {
    const out = buildPfEcr([slip({ statutory: { pfEmployerShare: 100, eps: 100 } })], ctx, pf);
    expect(out.errors.some((e) => /Employer PF stored by payroll/.test(e.message))).toBe(true);
  });

  it("removes separators and line breaks from names", () => {
    const out = buildPfEcr([slip({}, { name: "A#~#B\r\nC" })], ctx, pf);
    expect(fields(out.content)).toHaveLength(11);
    expect(fields(out.content)[1]).toBe("A B C");
  });

  it("produces an empty file and zero totals with no members", () => {
    const out = buildPfEcr([], ctx, pf);
    expect(out).toMatchObject({ content: "", rowCount: 0, totals: { members: 0, epfContribution: 0 } });
  });

  it("does not estimate EDLI/admin charges without a published rule", () => {
    const out = buildPfEcr([slip()], ctx, resolvePfRates(null, DEFAULT_PAYROLL_RULES));
    expect(out.totals.edliCharges).toBeNull();
    expect(out.totals.adminCharges).toBeNull();
    expect(out.totals.rateSource.source).toBe("PAYROLL_RULES");
    expect(out.totals.assumptions.length).toBeGreaterThan(0);
  });
});

describe("ESI monthly contribution", () => {
  const esi = resolveEsiRates(esiRule, DEFAULT_PAYROLL_RULES);

  it("writes the ESIC template columns with a BOM", () => {
    const out = buildEsiReturn([slip()], ctx, esi);
    expect(out.content.startsWith("\uFEFF")).toBe(true);
    const rows = csvRows(out.content);
    expect(rows[0]).toEqual(ESI_HEADERS);
    expect(rows[1]).toEqual(["1122334455", "Asha Rao", "30", "20000.00", "0", ""]);
    expect(out.totals).toMatchObject({ employees: 1, wages: 20000, employeeContribution: 150, employerContributionEstimate: 650 });
    expect(out.fileName).toBe("ESI_2030-04.csv");
  });

  it("includes covered employees without an ESI line and skips those above the ceiling", () => {
    const out = buildEsiReturn([
      slip({ lines: [] }, { employeeCode: "E1" }),
      slip({ grossEarnings: 50000, lines: [] }, { employeeCode: "E2", esiNumber: null }),
      slip({ grossEarnings: 50000, lines: [], statutory: { esiCovered: true, esiWages: 50000 } }, { employeeCode: "E3", esiNumber: "5544332211" }),
      slip({ grossEarnings: 15000, lines: [], statutory: { esiCovered: false } }, { employeeCode: "E4", esiNumber: null }),
    ], ctx, esi);
    expect(out.errors).toEqual([]);
    expect(csvRows(out.content).slice(1).map((r) => r[0])).toEqual(["1122334455", "5544332211"]);
  });

  it("decides coverage on gross without overtime", () => {
    const out = buildEsiReturn([slip({ grossEarnings: 23000, otPay: 3000, lines: [] })], ctx, esi);
    expect(out.rowCount).toBe(1);
    expect(csvRows(out.content)[1][3]).toBe("23000.00");
  });

  it("blocks covered employees without a valid IP number", () => {
    const out = buildEsiReturn([slip({}, { esiNumber: null }), slip({}, { employeeCode: "E2", esiNumber: "12AB" })], ctx, esi);
    expect(out.rowCount).toBe(0);
    expect(out.errors.map((e) => e.blocking)).toEqual([true, true]);
    expect(out.errors[1].message).toMatch(/10 digits/);
  });

  it("fills exit reason codes and the last working day", () => {
    const left = (type: string | null, code: string) => {
      const out = buildEsiReturn([slip({ lopDays: 26, grossEarnings: 0, lines: [] }, { dateOfLeaving: new Date("2030-03-31T00:00:00Z"), separationType: type })], ctx, esi);
      expect(csvRows(out.content)[1].slice(2)).toEqual(["0", "0.00", code, "31/03/2030"]);
    };
    left(null, "2"); left("RESIGNATION", "2"); left("RETIREMENT", "3"); left("DEATH", "5");
    expect(exitReasonCode("TERMINATION")).toBe(2);
  });

  it("marks a mid-month exit with code 2 and warns", () => {
    const out = buildEsiReturn([slip({ lopDays: 17.33 }, { dateOfLeaving: new Date("2030-04-10T00:00:00Z") })], ctx, esi);
    const row = csvRows(out.content)[1];
    expect(row[2]).toBe("10");
    expect(row.slice(4)).toEqual(["2", "10/04/2030"]);
    expect(out.errors[0]).toMatchObject({ blocking: false });
  });

  it("leaves the reason blank and flags zero-day rows without a known reason", () => {
    const out = buildEsiReturn([slip({ lopDays: 26, grossEarnings: 20000, lines: [{ code: "LOP", amount: 20000 }] })], ctx, esi);
    expect(csvRows(out.content)[1].slice(2)).toEqual(["0", "0.00", "", ""]);
    expect(out.totals.zeroDayRows).toBe(1);
    expect(out.errors[0]).toMatchObject({ blocking: false });
    expect(out.errors[0].message).toMatch(/reason code is left blank/);
  });

  it("reports payroll's employer contribution when stored and no estimate without a rule", () => {
    const out = buildEsiReturn([slip({ cost: { esi: 650 } })], ctx, resolveEsiRates(null, DEFAULT_PAYROLL_RULES));
    expect(out.totals.employerContributionPayroll).toBe(650);
    expect(out.totals.employerContributionEstimate).toBeNull();
    expect(out.totals.rateSource.source).toBe("PAYROLL_RULES");
  });

  it("rounds each employer share up to the next rupee in the estimate", () => {
    const out = buildEsiReturn([slip({ grossEarnings: 10001 })], ctx, esi);
    expect(out.totals.employerContributionEstimate).toBe(326); // 325.0325 → 326
  });
});

describe("Professional tax return", () => {
  const payload: PtPayload = { slabs: [
    { gender: "ALL", from: 0, to: 7500, amount: 0, monthOverrides: [] },
    { gender: "ALL", from: 7500, to: 10000, amount: 175, monthOverrides: [] },
    { gender: "ALL", from: 10000, to: null, amount: 200, monthOverrides: [{ month: 2, amount: 300 }] },
    { gender: "FEMALE", from: 0, to: 25000, amount: 0, monthOverrides: [] },
    { gender: "FEMALE", from: 25000, to: null, amount: 200, monthOverrides: [] },
  ] };
  const rule = { id: "r-pt", version: 1, sourceRef: "Notification T-3", payload };

  it("matches professionalTax() for every gross and gender", () => {
    for (const month of [2, 4]) {
      const { slabs } = resolvePtSlabs(rule, DEFAULT_PAYROLL_RULES, month);
      for (const gender of ["MALE", "FEMALE", null]) {
        for (const gross of [0, 7500, 7500.01, 10000, 10001, 25000, 25001, 90000]) {
          const i = findPtSlab(slabs, gross, gender);
          expect(i >= 0 ? slabs[i].amount : 0).toBe(professionalTax(payload, { monthlyGross: gross, gender, month }));
        }
      }
    }
  });

  it("uses payroll-rule slabs (gross strictly above from) without a rule", () => {
    const { slabs, source } = resolvePtSlabs(null, DEFAULT_PAYROLL_RULES, 4);
    expect(source.source).toBe("PAYROLL_RULES");
    expect(findPtSlab(slabs, 0)).toBe(-1);
    expect(findPtSlab(slabs, 12000)).toBe(0);
    expect(findPtSlab(slabs, 12000.5)).toBe(1);
  });

  it("summarises slab-wise counts and amounts and lists employees", () => {
    const slips = [
      slip({ grossEarnings: 20000, lines: [{ code: "PT", amount: 200 }] }, { employeeCode: "E1", gender: "MALE" }),
      slip({ grossEarnings: 9000, lines: [{ code: "PT", amount: 175 }] }, { employeeCode: "E2", gender: "MALE" }),
      slip({ grossEarnings: 20000, lines: [] }, { employeeCode: "E3", gender: "FEMALE" }),
      slip({ grossEarnings: 12000, lines: [{ code: "PT", amount: 150 }] }, { employeeCode: "E4", gender: "MALE" }),
    ];
    const out = buildPtReturn(slips, { ...ctx, state: "MH" }, resolvePtSlabs(rule, DEFAULT_PAYROLL_RULES, 4));
    expect(out.fileName).toBe("PT_MH_2030-04.csv");
    expect(out.rowCount).toBe(4);
    expect(out.totals.slabs.map((s) => [s.employees, s.taxDeducted, s.taxAsPerSlab])).toEqual([[0, 0, 0], [1, 175, 175], [2, 350, 400], [1, 0, 0], [0, 0, 0]]);
    expect(out.totals).toMatchObject({ employees: 4, taxDeducted: 525, taxAsPerSlab: 575, state: "MH" });
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toMatchObject({ employeeCode: "E4", blocking: false });
    expect(out.content).toContain('"Employee details"');
    expect(out.content).toContain('"E3","Asha Rao","FEMALE","20000.00","4","0.00","0.00"');
  });

  it("applies month overrides and stored PT gross", () => {
    const out = buildPtReturn([slip({ grossEarnings: 99999, statutory: { ptGross: 20000 }, lines: [{ code: "PT", amount: 300 }] }, { gender: "MALE" })], { month: "2030-02", workingDaysPerMonth: 26, state: "MH" }, resolvePtSlabs(rule, DEFAULT_PAYROLL_RULES, 2));
    expect(out.errors).toEqual([]);
    expect(out.totals.slabs[2]).toMatchObject({ rate: 300, employees: 1, taxDeducted: 300 });
  });

  it("flags a gross no slab covers", () => {
    const capped = { ...rule, payload: { slabs: [{ gender: "ALL" as const, from: 0, to: 100, amount: 0, monthOverrides: [] }] } };
    const out = buildPtReturn([slip({ grossEarnings: 500, lines: [] })], { ...ctx, state: "MH" }, resolvePtSlabs(capped, DEFAULT_PAYROLL_RULES, 4));
    expect(out.errors[0].message).toMatch(/not covered by any PT slab/);
  });
});

describe("LWF return", () => {
  const rule = { id: "r-lwf", version: 1, sourceRef: "Notification T-4", payload: { employeeAmount: 12, employerAmount: 36, frequency: "HALF_YEARLY" as const, deductionMonths: [6, 12], wageCeiling: 3000 } };

  it("refuses a month that is not a deduction month", () => {
    const out = buildLwfReturn([slip()], { ...ctx, state: "MH" }, rule);
    expect(out.rowCount).toBe(0);
    expect(out.errors[0]).toMatchObject({ blocking: true });
    expect(out.errors[0].message).toMatch(/not deducted in 2030-04/);
  });

  it("lists liable employees with employee and employer amounts", () => {
    const june = { month: "2030-06", workingDaysPerMonth: 26, state: "MH" };
    const out = buildLwfReturn([
      slip({ grossEarnings: 2500, lines: [{ code: "LWF", amount: 12 }] }, { employeeCode: "E1" }),
      slip({ grossEarnings: 5000, lines: [] }, { employeeCode: "E2" }),
      slip({ grossEarnings: 2000, lines: [] }, { employeeCode: "E3" }),
      slip({ grossEarnings: 0, lines: [] }, { employeeCode: "E4" }),
    ], june, rule);
    expect(out.rowCount).toBe(2);
    expect(out.totals).toMatchObject({ employees: 2, employeeContribution: 12, employeeContributionAsPerRule: 24, employerContribution: 72, frequency: "HALF_YEARLY" });
    expect(out.errors.map((e) => e.employeeCode)).toEqual(["E3"]);
    expect(out.totals.rateSource).toMatchObject({ source: "STATUTORY_RULE", ruleId: "r-lwf" });
    expect(out.fileName).toBe("LWF_MH_2030-06.csv");
  });
});
