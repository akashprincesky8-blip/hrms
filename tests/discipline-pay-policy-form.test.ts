import { describe, expect, it } from "vitest";
import { fineLimitText, policyFromForm } from "../src/app/(app)/disciplinary/pay-policy-form";
import { disciplinePolicySchema } from "../src/lib/discipline-pay";

const base = { fineCapPercent: "3", fineMaxMonths: "", suspensionCountsAsLop: "yes", firstDays: "90", firstPercent: "50", laterPercent: "75" };

describe("disciplinary pay policy editor", () => {
  it("builds the default policy and the server schema accepts it unchanged", () => {
    const policy = policyFromForm(base);
    expect(policy).toEqual({ fineCapPercent: 3, suspensionSubsistence: { firstDays: 90, firstPercent: 50, laterPercent: 75 }, suspensionCountsAsLop: true });
    // A blank recovery period gets the server default of 3 months (audit M12).
    expect(disciplinePolicySchema.parse(policy)).toEqual({ ...policy, fineMaxMonths: 3 });
  });

  it("sends fineMaxMonths only when filled, and zero subsistence is allowed", () => {
    const policy = policyFromForm({ ...base, fineMaxMonths: " 3 ", firstPercent: "0", laterPercent: "0", suspensionCountsAsLop: "no" });
    expect(policy.fineMaxMonths).toBe(3);
    expect(policy.suspensionSubsistence).toEqual({ firstDays: 90, firstPercent: 0, laterPercent: 0 });
    expect(policy.suspensionCountsAsLop).toBe(false);
    expect(disciplinePolicySchema.safeParse(policy).success).toBe(true);
    expect("fineMaxMonths" in policyFromForm(base)).toBe(false);
  });

  it("sends null for an explicit no-limit recovery period and shows it as no limit (needs-lead #17)", () => {
    const policy = policyFromForm({ ...base, fineLimit: "none", fineMaxMonths: "6" });
    expect(policy.fineMaxMonths).toBeNull();
    expect(disciplinePolicySchema.parse(policy).fineMaxMonths).toBeNull();
    // "Limit" with blank months keeps the server default of 3; with a number, that number.
    expect("fineMaxMonths" in policyFromForm({ ...base, fineLimit: "months" })).toBe(false);
    expect(policyFromForm({ ...base, fineLimit: "months", fineMaxMonths: "6" }).fineMaxMonths).toBe(6);
    // No limit ignores an invalid months value instead of refusing the form.
    expect(policyFromForm({ ...base, fineLimit: "none", fineMaxMonths: "0" }).fineMaxMonths).toBeNull();
    expect(fineLimitText(null)).toBe("no limit");
    expect(fineLimitText(1)).toBe("1 payroll month");
    expect(fineLimitText(3)).toBe("3 payroll months");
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
