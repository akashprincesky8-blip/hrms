import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { SUPPLIER_INVOICE_GRACE_DAYS, supplierInvoiceDateProblem } from "../src/lib/contractor-invoice";
import { employerCosts, resolveTerms } from "../src/lib/compensation";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { openingFor, openingInputSchema } from "../src/lib/tax-opening";

// Unit checks for the pay/billing audit (c-pay-billing.md): C15, C24, C04.

const TERMS = {
  state: "Maharashtra", category: "Skilled", source: "Notified minimum wages", eligibility: "All staff",
  minimum: 8000, pfEmployeeRate: 12, pfEmployerRate: 12, pfWageCeiling: 15000,
  esiEmployeeRate: 0.75, esiEmployerRate: 3.25, esiGrossCeiling: 21000,
  ptAnnualSlabs: [{ from: 0, to: 7500, monthly: 0 }, { from: 7500, to: 10000, monthly: 175 }, { from: 10000, to: 9999999, monthly: 200 }],
  insurance: 0, mediclaim: 0, food: 0, transport: 0, gratuityProvision: 0, welfareEmployee: 12, welfareEmployer: 36,
};

describe("supplier invoice date (audit C24)", () => {
  it("accepts the supply month and up to the grace days after it", () => {
    expect(SUPPLIER_INVOICE_GRACE_DAYS).toBe(45);
    expect(supplierInvoiceDateProblem("2026-11", "2026-11-01")).toBeNull();
    expect(supplierInvoiceDateProblem("2026-11", "2026-11-30")).toBeNull();
    // Billed after month end, as providers do.
    expect(supplierInvoiceDateProblem("2026-11", "2026-12-05")).toBeNull();
    expect(supplierInvoiceDateProblem("2026-11", "2027-01-14")).toBeNull(); // 30 Nov + 45 days
    expect(supplierInvoiceDateProblem("2026-11", "2027-01-15")).toBe("The invoice date must be in the supply month or within 45 days after it (by 2027-01-14)");
    expect(supplierInvoiceDateProblem("2026-11", "2026-10-31")).toBe("The invoice date cannot be before its supply month");
    // February and the year end.
    expect(supplierInvoiceDateProblem("2027-02", "2027-04-14")).toBeNull();
    expect(supplierInvoiceDateProblem("2027-02", "2027-04-15")).toMatch(/by 2027-04-14/);
    expect(supplierInvoiceDateProblem("2026-12", "2027-01-20")).toBeNull();
  });
});

describe("employer cost includes benefit premiums and PF extras (audit C15)", () => {
  it("adds the employer benefit premium and EDLI / admin charges to employerCost", () => {
    const { t } = resolveTerms({ ...TERMS }, DEFAULT_PAYROLL_RULES, 10000);
    const plain = employerCosts(t, 10000, 20000, 10000, 20000);
    expect(plain.benefits).toBeUndefined();
    const withExtras = employerCosts(t, 10000, 20000, 10000, 20000, { benefitsEmployer: 700, pfExtras: 100 });
    expect(withExtras.benefits).toBe(700);
    expect(withExtras.employerCost).toBe(Math.round((plain.employerCost + 800) * 100) / 100);
    // The schedule-only figures do not move.
    expect(withExtras.monthly).toBe(plain.monthly);
    expect(withExtras.pf).toBe(plain.pf);
    expect(withExtras.esi).toBe(plain.esi);
  });
});

describe("opening YTD (audit C04)", () => {
  const balance = { id: "o", throughMonth: "2026-08", salary: 900000, tds: 50000, pf: 10800, pt: 1000 };
  it("counts only for months after the months it covers", () => {
    expect(openingFor(balance, "2026-09")).toBe(balance);
    expect(openingFor(balance, "2026-08")).toBeNull();
    expect(openingFor(undefined, "2026-09")).toBeNull();
  });
  it("validates the figures with readable messages", () => {
    const ok = openingInputSchema.safeParse({ employeeCode: "E1", fy: "2026-27", throughMonth: "2026-08", taxableSalary: 900000, tds: 50000 });
    expect(ok.success).toBe(true);
    const negative = openingInputSchema.safeParse({ employeeCode: "E1", fy: "2026-27", throughMonth: "2026-08", taxableSalary: -1, tds: 0 });
    expect(negative.success).toBe(false);
    expect(negative.error?.issues[0].message).toBe("The taxable salary paid cannot be negative");
    const badFy = openingInputSchema.safeParse({ employeeCode: "E1", fy: "2026", throughMonth: "2026-08", taxableSalary: 0, tds: 0 });
    expect(badFy.error?.issues[0].message).toBe("Financial year must look like 2026-27");
    const missing = openingInputSchema.safeParse({ employeeCode: "E1", fy: "2026-27", throughMonth: "2026-08", taxableSalary: 0 });
    expect(missing.error?.issues[0].message).toBe("Enter the TDS deducted (0 if none)");
  });
});
