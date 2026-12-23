import { describe, expect, it } from "vitest";
import type { StatutoryRule } from "@prisma/client";
import {
  KIND_META, PAYLOAD_SCHEMAS, RULE_KINDS, minimumWageFor, normalizeRule, parsePayload, periodMonths, planPublish, planRetire,
  professionalTax, ruleFor, selectRule, sourceRefSchema, type FieldSpec, type PtPayload, type MinWagePayload,
} from "../src/lib/statutory-rules";
import { ApiError } from "../src/lib/errors";

// Test-only numbers: these are arbitrary shapes, not statutory values.
const pf = { employeeRate: 10, employerRate: 10, epsRate: 5, edliRate: 0.5, adminChargesRate: 0.5, wageCeiling: 1000, ceilingApplies: true };
const esi = { employeeRate: 1, employerRate: 2, grossCeiling: 5000, contributionPeriods: [{ fromMonth: 4, toMonth: 9 }, { fromMonth: 10, toMonth: 3 }] };
const pt = { slabs: [{ from: 0, to: 100, amount: 0 }, { from: 100, to: 200, amount: 10 }, { from: 200, to: null, amount: 20, monthOverrides: [{ month: 2, amount: 30 }] }] };
const lwf = { employeeAmount: 1, employerAmount: 2, frequency: "HALF_YEARLY", deductionMonths: [6, 12], wageCeiling: null };
const minWage = { rates: [{ industry: "Engineering", zone: "Zone A", skillCategory: "SKILLED", basicPerMonth: 100, vdaPerMonth: 5, basicPerDay: null, vdaPerDay: null }] };
const bonus = { minPercent: 1, maxPercent: 2, eligibilityWageCeiling: 100, calculationCeiling: 50, useMinimumWageIfHigher: true };
const gratuity = { ceilingAmount: 1000, daysPerYear: 10, divisor: 20, minimumServiceYears: 3 };
const ot = { rateMultiplier: 1.5, maxHoursPerDay: null, maxHoursPerWeek: 10, maxHoursPerQuarter: null };
const tds = { regime: "NEW", slabs: [{ upto: 100, rate: 0 }, { upto: null, rate: 10 }], standardDeduction: 10, rebateLimit: 0, rebateMarginalRelief: false, cessRate: 1 };
const valid = { PF: pf, ESI: esi, PT: pt, LWF: lwf, MIN_WAGE: minWage, BONUS: bonus, GRATUITY: gratuity, OT: ot, TDS: tds } as const;

const fail = (kind: keyof typeof valid, payload: unknown) => {
  const r = parsePayload(kind, payload);
  expect(r.success).toBe(false);
  return r.success ? "" : r.message;
};

describe("statutory payload validation", () => {
  it("accepts a well-formed payload of every kind and fills defaults", () => {
    for (const kind of RULE_KINDS) expect(parsePayload(kind, valid[kind]).success, kind).toBe(true);
    const parsed = parsePayload("PT", pt);
    expect(parsed.success && parsed.data.slabs[0]).toMatchObject({ gender: "ALL", monthOverrides: [] });
  });

  it("keeps the form description in step with each schema", () => {
    const keys = (schema: unknown) => Object.keys((schema as { def?: { shape?: object }; _zod?: { def: { shape?: object; in?: { _zod: { def: { shape: object } } } } } })._zod?.def.shape ?? {});
    for (const kind of RULE_KINDS) {
      const shape = keys(PAYLOAD_SCHEMAS[kind]);
      const described = KIND_META[kind].fields.map((f: FieldSpec) => f.key);
      expect(described.sort(), kind).toEqual(shape.sort());
    }
  });

  it("requires every defining number and rejects unknown keys", () => {
    expect(fail("PF", { ...pf, wageCeiling: undefined })).toMatch(/PF wage ceiling/);
    expect(fail("PF", { ...pf, extra: 1 })).toBeTruthy();
    expect(fail("GRATUITY", { ceilingAmount: 1, daysPerYear: 1, divisor: 1 })).toMatch(/Minimum continuous service/);
  });

  it("bounds rates to 0–100 and checks related fields", () => {
    expect(fail("PF", { ...pf, employeeRate: 101 })).toMatch(/Employee contribution: Cannot exceed 100%/);
    expect(fail("ESI", { ...esi, employerRate: -1 })).toMatch(/negative/);
    expect(fail("PF", { ...pf, epsRate: 11 })).toMatch(/EPS share/);
    expect(fail("BONUS", { ...bonus, minPercent: 3 })).toMatch(/Maximum bonus/);
    expect(fail("OT", { ...ot, rateMultiplier: 0.5 })).toMatch(/ordinary rate/);
    expect(fail("OT", { ...ot, maxHoursPerWeek: null })).toMatch(/at least one/);
  });

  it("requires PT slabs to be ascending, contiguous and non-overlapping per gender", () => {
    expect(fail("PT", { slabs: [{ from: 50, to: 100, amount: 0 }] })).toMatch(/Slab 1 · Gross above: The first everyone slab must start at 0/);
    expect(fail("PT", { slabs: [{ from: 0, to: 100, amount: 0 }, { from: 90, to: 200, amount: 1 }] })).toMatch(/Slab 2 · Gross above: .*start at 100/);
    expect(fail("PT", { slabs: [{ from: 0, to: 100, amount: 0 }, { from: 150, to: 200, amount: 1 }] })).toMatch(/without gaps/);
    expect(fail("PT", { slabs: [{ from: 0, to: null, amount: 0 }, { from: 100, to: 200, amount: 1 }] })).toMatch(/no upper limit must be the last/);
    expect(fail("PT", { slabs: [{ from: 0, to: 0, amount: 0 }] })).toMatch(/Upper limit must be more/);
    expect(fail("PT", { slabs: [{ from: 0, to: null, amount: 1, monthOverrides: [{ month: 2, amount: 1 }, { month: 2, amount: 2 }] }] })).toMatch(/only once/);
    expect(fail("PT", { slabs: [{ from: 0, to: null, amount: 1, monthOverrides: [{ month: 13, amount: 1 }] }] })).toMatch(/Month 1 · Month: Month must be 1–12/);
    // Separate gender series each start at zero.
    expect(parsePayload("PT", { slabs: [{ gender: "FEMALE", from: 0, to: null, amount: 0 }, { gender: "MALE", from: 0, to: 100, amount: 0 }, { gender: "MALE", from: 100, to: null, amount: 5 }] }).success).toBe(true);
  });

  it("checks ESI periods cover the year once and LWF months fit the frequency", () => {
    expect(periodMonths({ fromMonth: 10, toMonth: 3 })).toEqual([10, 11, 12, 1, 2, 3]);
    expect(fail("ESI", { ...esi, contributionPeriods: [{ fromMonth: 4, toMonth: 9 }] })).toMatch(/all 12 months/);
    expect(fail("ESI", { ...esi, contributionPeriods: [{ fromMonth: 1, toMonth: 12 }, { fromMonth: 6, toMonth: 6 }] })).toMatch(/overlap/);
    expect(fail("LWF", { ...lwf, deductionMonths: [6] })).toMatch(/exactly 2/);
    expect(fail("LWF", { ...lwf, frequency: "YEARLY", deductionMonths: [1, 1] })).toMatch(/only once/);
    expect(fail("LWF", { ...lwf, frequency: "WEEKLY" })).toMatch(/Deducted/);
  });

  it("requires a monthly or daily minimum wage with its VDA and unique rows", () => {
    const row = minWage.rates[0];
    expect(fail("MIN_WAGE", { rates: [{ ...row, basicPerMonth: null, vdaPerMonth: null }] })).toMatch(/Row 1 · Basic: Enter the monthly or the daily/);
    expect(fail("MIN_WAGE", { rates: [{ ...row, vdaPerMonth: null }] })).toMatch(/together/);
    expect(fail("MIN_WAGE", { rates: [row, { ...row, industry: " engineering " }] })).toMatch(/listed twice/);
    expect(fail("MIN_WAGE", { rates: [] })).toMatch(/at least one/);
  });

  it("normalises the rule envelope: state rules, source citation and dates", () => {
    const base = { kind: "PT", state: "mh", effectiveFrom: "2030-04-01", payload: pt, sourceRef: "Notification No. X-12 dated 01-03-2030" };
    expect(normalizeRule(base)).toMatchObject({ state: "MH", effectiveTo: null, notes: null });
    const err = (input: unknown) => { try { normalizeRule(input); } catch (e) { expect(e).toBeInstanceOf(ApiError); return (e as ApiError).message; } throw new Error("expected failure"); };
    expect(err({ ...base, state: "" })).toMatch(/state-wise/);
    expect(err({ ...base, kind: "PF", payload: pf })).toMatch(/central rule/);
    expect(err({ ...base, effectiveTo: "2030-03-31" })).toMatch(/cannot be before/);
    expect(err({ ...base, effectiveFrom: "2030-02-30" })).toMatch(/Effective from/);
    expect(err({ ...base, sourceRef: "" })).toMatch(/^Source: Cite the government notification/);
    expect(err({ ...base, sourceRef: "see the notice" })).toMatch(/Source/);
    expect(err({ ...base, payload: { slabs: [] } })).toMatch(/Slabs on monthly gross: Add at least one slab/);
    expect(sourceRefSchema.safeParse("https://example.gov.in/notice").success).toBe(true);
    expect(sourceRefSchema.safeParse("javascript://alert").success).toBe(false);
  });
});

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
let seq = 0;
function rule(over: Partial<StatutoryRule>): StatutoryRule {
  seq++;
  return {
    id: `r${seq}`, companyId: "c", kind: "PT", state: "MH", effectiveFrom: day("2030-01-01"), effectiveTo: null, payloadJson: pt,
    sourceRef: "N-1", notes: null, status: "PUBLISHED", version: seq, supersedesId: null, createdById: "a", reviewedById: "b",
    reviewedAt: null, publishedById: "b", publishedAt: null, createdAt: new Date(), updatedAt: new Date(), ...over,
  };
}

describe("rule selection", () => {
  it("prefers the exact state over the central rule", () => {
    const central = rule({ state: null, kind: "BONUS" });
    const state = rule({ state: "KA", kind: "BONUS" });
    expect(selectRule([central, state], { kind: "BONUS", state: "ka", on: day("2030-06-01") })?.id).toBe(state.id);
    expect(selectRule([central, state], { kind: "BONUS", state: "MH", on: day("2030-06-01") })?.id).toBe(central.id);
    expect(selectRule([central, state], { kind: "BONUS", on: day("2030-06-01") })?.id).toBe(central.id);
  });

  it("includes both ends of the effective range and ignores non-published rules", () => {
    const r = rule({ effectiveFrom: day("2030-04-01"), effectiveTo: day("2030-09-30") });
    const draft = rule({ status: "DRAFT", effectiveFrom: day("2029-01-01") });
    const rows = [r, draft];
    expect(selectRule(rows, { kind: "PT", state: "MH", on: day("2030-03-31") })).toBeNull();
    expect(selectRule(rows, { kind: "PT", state: "MH", on: day("2030-04-01") })?.id).toBe(r.id);
    expect(selectRule(rows, { kind: "PT", state: "MH", on: new Date("2030-09-30T18:30:00.000Z") })?.id).toBe(r.id);
    expect(selectRule(rows, { kind: "PT", state: "MH", on: day("2030-10-01") })).toBeNull();
  });

  it("throws 409 when two published rules overlap", () => {
    const rows = [rule({ version: 1 }), rule({ version: 2, effectiveFrom: day("2030-06-01") })];
    expect(() => selectRule(rows, { kind: "PT", state: "MH", on: day("2030-07-01") })).toThrow(/Two published Professional Tax \(MH\) rules/);
    try { selectRule(rows, { kind: "PT", state: "MH", on: day("2030-07-01") }); } catch (e) { expect((e as ApiError).status).toBe(409); }
    expect(selectRule(rows, { kind: "PT", state: "MH", on: day("2030-05-01") })?.version).toBe(1);
  });

  it("ruleFor queries the company's published rules and parses the payload", async () => {
    const rows = [rule({ state: "MH" })];
    let where: unknown;
    const fake = { statutoryRule: { findMany: async (args: { where: unknown }) => { where = args.where; return rows; } } };
    const found = await ruleFor(fake as never, { companyId: "c", kind: "PT", state: "MH", on: day("2030-02-10") });
    expect(found?.payload.slabs[2].monthOverrides[0].amount).toBe(30);
    expect(where).toMatchObject({ companyId: "c", kind: "PT", status: "PUBLISHED" });
    const broken = { statutoryRule: { findMany: async () => [rule({ payloadJson: { slabs: "x" } })] } };
    await expect(ruleFor(broken as never, { companyId: "c", kind: "PT", state: "MH", on: day("2030-02-10") })).rejects.toThrow(/invalid values/);
  });
});

describe("publish and retire planning", () => {
  const candidate = (over: Partial<StatutoryRule>) => rule({ status: "REVIEWED", ...over });

  it("closes the previous open-ended version the day before the new one", () => {
    const old = rule({ effectiveFrom: day("2029-04-01") });
    const steps = planPublish(candidate({ effectiveFrom: day("2030-04-01") }), [old]);
    expect(steps).toEqual([{ type: "close", id: old.id, version: old.version, effectiveTo: day("2030-03-31") }]);
    // An already-ended earlier rule is untouched.
    expect(planPublish(candidate({ effectiveFrom: day("2030-04-01") }), [rule({ effectiveFrom: day("2029-01-01"), effectiveTo: day("2030-03-31") })])).toEqual([]);
  });

  it("retires a fully superseded version only when the candidate supersedes it", () => {
    const old = rule({ effectiveFrom: day("2030-04-01") });
    expect(planPublish(candidate({ effectiveFrom: day("2030-04-01"), supersedesId: old.id }), [old])).toEqual([{ type: "retire", id: old.id, version: old.version }]);
    expect(() => planPublish(candidate({ effectiveFrom: day("2030-04-01") }), [old])).toThrow(/overlap published version/);
  });

  it("refuses a publish that would leave overlapping or truncated rules", () => {
    const open = rule({ effectiveFrom: day("2029-04-01") });
    expect(() => planPublish(candidate({ effectiveFrom: day("2030-04-01"), effectiveTo: day("2030-06-30") }), [open])).toThrow(/continues after/);
    const later = rule({ effectiveFrom: day("2031-01-01") });
    expect(() => planPublish(candidate({ effectiveFrom: day("2030-04-01") }), [later])).toThrow(/overlap/);
    expect(planPublish(candidate({ effectiveFrom: day("2030-04-01"), effectiveTo: day("2030-12-31") }), [later])).toEqual([]);
    const ending = rule({ effectiveFrom: day("2031-01-01"), effectiveTo: day("2032-12-31") });
    expect(() => planPublish(candidate({ effectiveFrom: day("2030-04-01"), effectiveTo: day("2031-06-30"), supersedesId: ending.id }), [ending])).toThrow(/overlap/);
  });

  it("plans a retirement as an end date or a full withdrawal", () => {
    const r = rule({ effectiveFrom: day("2030-01-01"), effectiveTo: day("2030-12-31") });
    expect(planRetire(r, null)).toEqual({ type: "retire", changedFrom: day("2030-01-01"), changedTo: day("2030-12-31") });
    expect(planRetire(r, day("2030-06-30"))).toEqual({ type: "end", effectiveTo: day("2030-06-30"), changedFrom: day("2030-07-01"), changedTo: day("2030-12-31") });
    expect(() => planRetire(r, day("2029-12-31"))).toThrow(/cannot be before/);
    expect(() => planRetire(r, day("2030-12-31"))).toThrow(/already ends/);
  });
});

describe("payroll-facing helpers", () => {
  it("picks the PT slab by gross, gender and month", () => {
    const parsed = parsePayload("PT", { slabs: [...pt.slabs, { gender: "FEMALE", from: 0, to: null, amount: 0 }] });
    const payload = (parsed.success ? parsed.data : null) as PtPayload;
    expect(professionalTax(payload, { monthlyGross: 0, month: 1 })).toBe(0);
    expect(professionalTax(payload, { monthlyGross: 100, month: 1 })).toBe(0);
    expect(professionalTax(payload, { monthlyGross: 100.01, month: 1 })).toBe(10);
    expect(professionalTax(payload, { monthlyGross: 500, month: 1, gender: "MALE" })).toBe(20);
    expect(professionalTax(payload, { monthlyGross: 500, month: 2, gender: "MALE" })).toBe(30);
    expect(professionalTax(payload, { monthlyGross: 500, month: 2, gender: "FEMALE" })).toBe(0);
  });

  it("finds a minimum-wage row case-insensitively", () => {
    const payload = minWage as unknown as MinWagePayload;
    expect(minimumWageFor(payload, { industry: "engineering", zone: "zone a", skillCategory: "SKILLED" })?.basicPerMonth).toBe(100);
    expect(minimumWageFor(payload, { industry: "engineering", zone: "zone a", skillCategory: "UNSKILLED" })).toBeNull();
  });
});
