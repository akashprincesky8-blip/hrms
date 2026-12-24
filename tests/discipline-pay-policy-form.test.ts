import { describe, expect, it } from "vitest";
import { policyFromForm } from "../src/app/(app)/disciplinary/pay-policy-form";
import { disciplinePolicySchema } from "../src/lib/discipline-pay";

const base = { fineCapPercent: "3", fineMaxMonths: "", suspensionCountsAsLop: "yes", firstDays: "90", firstPercent: "50", laterPercent: "75" };

describe("disciplinary pay policy editor", () => {
  it("builds the default policy and the server schema accepts it unchanged", () => {
    const policy = policyFromForm(base);
    expect(policy).toEqual({ fineCapPercent: 3, suspensionSubsistence: { firstDays: 90, firstPercent: 50, laterPercent: 75 }, suspensionCountsAsLop: true });
    expect(disciplinePolicySchema.parse(policy)).toEqual(policy);
  });

  it("sends fineMaxMonths only when filled, and zero subsistence is allowed", () => {
    const policy = policyFromForm({ ...base, fineMaxMonths: " 3 ", firstPercent: "0", laterPercent: "0", suspensionCountsAsLop: "no" });
    expect(policy.fineMaxMonths).toBe(3);
    expect(policy.suspensionSubsistence).toEqual({ firstDays: 90, firstPercent: 0, laterPercent: 0 });
    expect(policy.suspensionCountsAsLop).toBe(false);
    expect(disciplinePolicySchema.safeParse(policy).success).toBe(true);
    expect("fineMaxMonths" in policyFromForm(base)).toBe(false);
  });

  it("rejects values the server schema would reject, with a readable message", () => {
    expect(() => policyFromForm({ ...base, fineCapPercent: "101" })).toThrow(/Fine cap must be a number from 0 to 100/);
    expect(() => policyFromForm({ ...base, fineCapPercent: "" })).toThrow(/Fine cap is required/);
    expect(() => policyFromForm({ ...base, fineMaxMonths: "1.5" })).toThrow(/whole number from 1 to 120/);
    expect(() => policyFromForm({ ...base, fineMaxMonths: "0" })).toThrow(/from 1 to 120/);
    expect(() => policyFromForm({ ...base, firstDays: "abc" })).toThrow(/First period/);
    expect(() => policyFromForm({ ...base, laterPercent: "-1" })).toThrow(/after the first period/);
  });
});
