import { describe, expect, it } from "vitest";
import {
  ESTABLISHMENT_CODE_RE, buildEsiReturn, expectedEstablishmentKeys, payslipPlant, buildLwfReturn, buildPfEcr, buildPtReturn, establishmentOf, filingScopeKey, listEstablishments,
  liableForReturn, multipleEstablishmentsWarning, normalizeEstablishmentCode, parseFilingScope, resolveEsiRates, resolvePfRates,
  resolvePtSlabs, scopesOverlap, unassignedWarning, type FilingEmployee, type FilingSlip,
} from "../src/lib/statutory-files";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";

// Test numbers only; not statutory values.
const MONTH = "2030-04";
const ctx = { month: MONTH, workingDaysPerMonth: 26 };
const pune = { id: "p1", name: "Pune", pfEstablishmentCode: "MHPUN0000001", esiEmployerCode: "11000000000000001", ptRegistrationNo: "27000000001P", lwfRegistrationNo: null };
const nashik = { id: "p2", name: "Nashik", pfEstablishmentCode: "MHNSK0000002", esiEmployerCode: "11000000000000001", ptRegistrationNo: null, lwfRegistrationNo: null };

function slip(code: string, plant: FilingEmployee["plant"], lines = [{ code: "PF", amount: 1200 }, { code: "ESI", amount: 150 }, { code: "PT", amount: 200 }]): FilingSlip {
  return {
    employee: { employeeCode: code, name: `Name ${code}`, uanNumber: `1002003004${code.slice(-2)}`, esiNumber: `11223344${code.slice(-2)}`, gender: "FEMALE", dateOfBirth: new Date("1990-01-01T00:00:00Z"), dateOfJoining: new Date("2020-01-01T00:00:00Z"), state: "MH", plant },
    grossEarnings: 20000, otPay: 0, lopDays: 0, basic: 10000, components: [], lines: [{ code: "BASIC", amount: 10000 }, ...lines], statutory: null, cost: null,
  };
}

describe("establishment scope keys", () => {
  it("keeps whole-company and whole-state keys unchanged and prefixes establishment codes", () => {
    expect(filingScopeKey(null, null)).toBeNull();
    expect(filingScopeKey("MH", null)).toBe("MH");
    expect(filingScopeKey(null, "MHPUN0000001")).toBe("#MHPUN0000001");
    expect(filingScopeKey("MH", "27000000001P")).toBe("MH#27000000001P");
    for (const [state, code] of [[null, null], ["MH", null], [null, "AB/12-3"], ["KA", "XYZ123"]] as const) {
      expect(parseFilingScope(filingScopeKey(state, code))).toEqual({ state, establishment: code });
    }
    // Codes accepted by the plant master never contain the separator.
    expect(ESTABLISHMENT_CODE_RE.test("AB#12")).toBe(false);
    expect(normalizeEstablishmentCode(" mh pun 0000001 ")).toBe("MHPUN0000001");
    expect(normalizeEstablishmentCode("  ")).toBeNull();
  });

  it("treats a whole-company return and its establishment returns as overlapping, different codes as independent", () => {
    expect(scopesOverlap(null, "#A")).toBe(true);
    expect(scopesOverlap("#A", "#A")).toBe(true);
    expect(scopesOverlap("#A", "#B")).toBe(false);
    expect(scopesOverlap(null, null)).toBe(true);
    expect(scopesOverlap("MH", "MH#R1")).toBe(true);
    expect(scopesOverlap("MH#R1", "MH#R2")).toBe(false);
    expect(scopesOverlap("KA", "MH#R1")).toBe(false);
    expect(scopesOverlap("KA", "MH")).toBe(false);
  });
});

describe("grouping employees by their plant's code", () => {
  const a = slip("E01", pune);
  const b = slip("E02", nashik);
  const c = slip("E03", { id: "p3", name: "Office" });
  const d = slip("E04", null, [{ code: "PF", amount: 0 }]);

  it("reads the code for each kind of return from the plant", () => {
    expect(establishmentOf(a, "PF_ECR")).toBe("MHPUN0000001");
    expect(establishmentOf(b, "ESI_RETURN")).toBe("11000000000000001");
    expect(establishmentOf(b, "PT_RETURN")).toBeNull();
    expect(establishmentOf(d, "PF_ECR")).toBeNull();
    expect(liableForReturn(d, "PF_ECR")).toBe(false);
    expect(liableForReturn(c, "ESI_RETURN")).toBe(true);
  });

  it("warns about liable employees at plants without a code, and only them", () => {
    const warning = unassignedWarning([c, d], "PF_ECR");
    expect(warning).toMatchObject({ blocking: false });
    expect(warning!.message).toMatch(/^1 employee\(s\) with a PF deduction are at plants with no PF establishment code \(Office\)/);
    expect(warning!.message).toContain("E03");
    expect(warning!.message).not.toContain("E04");
    expect(unassignedWarning([d], "PF_ECR")).toBeNull();
    expect(unassignedWarning([], "ESI_RETURN")).toBeNull();
  });

  it("warns on a combined return only when plants carry two or more codes", () => {
    expect(multipleEstablishmentsWarning([a, b, c], "PF_ECR")!.message).toMatch(/2 different PF establishment codes \(MHNSK0000002, MHPUN0000001\)/);
    // Pune and Nashik share one ESI code: no change for the ESI return.
    expect(multipleEstablishmentsWarning([a, b, c], "ESI_RETURN")).toBeNull();
    expect(multipleEstablishmentsWarning([c, d], "PF_ECR")).toBeNull();
  });

  it("builds an establishment file from that establishment's employees and names the code", () => {
    const pf = resolvePfRates(null, DEFAULT_PAYROLL_RULES);
    const mine = [a, b, c].filter((s) => establishmentOf(s, "PF_ECR") === "MHPUN0000001");
    const ecr = buildPfEcr(mine, { ...ctx, establishment: "MHPUN0000001" }, pf);
    expect(ecr.fileName).toBe("ECR_MHPUN0000001_2030-04.txt");
    expect(ecr.rowCount).toBe(1);
    expect(ecr.content.split(/\r\n/).filter(Boolean)).toHaveLength(1);
    // Without an establishment the file and name are exactly as before.
    const whole = buildPfEcr([a, b, c], ctx, pf);
    expect(whole.fileName).toBe("ECR_2030-04.txt");
    expect(whole.rowCount).toBe(3);
    expect(buildPfEcr([a], ctx, pf).content).toBe(ecr.content);

    expect(buildEsiReturn([a], { ...ctx, establishment: "AB/12" }, resolveEsiRates(null, DEFAULT_PAYROLL_RULES)).fileName).toBe("ESI_AB-12_2030-04.csv");
    const pt = buildPtReturn([a], { ...ctx, state: "MH", establishment: "27000000001P" }, resolvePtSlabs(null, DEFAULT_PAYROLL_RULES, 4));
    expect(pt.fileName).toBe("PT_MH_27000000001P_2030-04.csv");
    expect(pt.content).toContain("Professional tax return MH registration 27000000001P 2030-04");
    expect(buildPtReturn([a], { ...ctx, state: "MH" }, resolvePtSlabs(null, DEFAULT_PAYROLL_RULES, 4)).fileName).toBe("PT_MH_2030-04.csv");
    const lwfRule = { id: "r", version: 1, sourceRef: "T", payload: { frequency: "HALF_YEARLY", deductionMonths: [4], employeeAmount: 6, employerAmount: 18, wageCeiling: null } } as unknown as Parameters<typeof buildLwfReturn>[2];
    expect(buildLwfReturn([a], { ...ctx, state: "MH", establishment: "LWF001" }, lwfRule).fileName).toBe("LWF_MH_LWF001_2030-04.csv");
  });
});

describe("listing establishments from the plant master", () => {
  const plants = [
    { ...pune, state: "MH", employees: 10 },
    { ...nashik, state: "MH", employees: 5 },
    { id: "p3", name: "Office", state: "KA", pfEstablishmentCode: null, esiEmployerCode: null, ptRegistrationNo: null, lwfRegistrationNo: null, employees: 2 },
    { id: "p4", name: "Depot", state: null, pfEstablishmentCode: "MHPUN0000001", esiEmployerCode: null, ptRegistrationNo: "999", lwfRegistrationNo: null, employees: 1 },
  ];

  it("groups plants by code and lists plants without one (with unplaced employees for PF/ESI)", () => {
    expect(listEstablishments(plants, "PF_ECR", 3)).toEqual({
      establishments: [
        { key: "#MHNSK0000002", code: "MHNSK0000002", state: null, plants: ["Nashik"], employees: 5 },
        { key: "#MHPUN0000001", code: "MHPUN0000001", state: null, plants: ["Depot", "Pune"], employees: 11 },
      ],
      unassigned: [{ state: null, plants: ["No plant", "Office"], employees: 5 }],
    });
    expect(listEstablishments(plants, "ESI_RETURN").establishments).toEqual([
      { key: "#11000000000000001", code: "11000000000000001", state: null, plants: ["Nashik", "Pune"], employees: 15 },
    ]);
  });

  it("groups PT and LWF registrations by state and skips plants without a state", () => {
    expect(listEstablishments(plants, "PT_RETURN", 3)).toEqual({
      establishments: [{ key: "MH#27000000001P", code: "27000000001P", state: "MH", plants: ["Pune"], employees: 10 }],
      unassigned: [{ state: "KA", plants: ["Office"], employees: 2 }, { state: "MH", plants: ["Nashik"], employees: 5 }],
    });
    expect(listEstablishments(plants, "LWF_RETURN").establishments).toEqual([]);
  });

  it("a company whose plants share one code has a single establishment", () => {
    const one = plants.slice(0, 2).map((p) => ({ ...p, pfEstablishmentCode: "MHPUN0000001" }));
    expect(listEstablishments(one, "PF_ECR")).toEqual({
      establishments: [{ key: "#MHPUN0000001", code: "MHPUN0000001", state: null, plants: ["Nashik", "Pune"], employees: 15 }],
      unassigned: [],
    });
  });
});

describe("plant of a payslip and expected establishments", () => {
  it("prefers the plant stamped on the payslip and falls back to the employee's current plant", () => {
    expect(payslipPlant<FilingEmployee["plant"]>({ location: pune, employee: { location: nashik } })).toBe(pune);
    expect(payslipPlant<FilingEmployee["plant"]>({ location: null, employee: { location: nashik } })).toBe(nashik);
    expect(payslipPlant({ employee: { location: null } })).toBeNull();
  });

  it("lists the establishment keys a month's payroll calls for", () => {
    const noPf = slip("E05", nashik, [{ code: "PT", amount: 200 }]);
    const slips = [slip("E01", pune), slip("E02", pune), noPf, slip("E03", { id: "p3", name: "Office" })];
    // Nashik has no PF member this month, so no Nashik ECR is expected.
    expect(expectedEstablishmentKeys(slips, "PF_ECR")).toEqual(["#MHPUN0000001"]);
    expect(expectedEstablishmentKeys(slips, "ESI_RETURN")).toEqual(["#11000000000000001"]);
    expect(expectedEstablishmentKeys(slips, "PT_RETURN")).toEqual(["MH#27000000001P"]);
    expect(expectedEstablishmentKeys(slips, "LWF_RETURN")).toEqual([]);
  });
});
