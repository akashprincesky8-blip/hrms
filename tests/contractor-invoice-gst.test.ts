import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { companyGstState, gstStateCode, isIntraStateSupply, supplierGstProblem } from "../src/lib/contractor-invoice";

// GSTINs: state code + PAN + entity + Z + check (structure only).
const MH = "27AAAAA0000A1Z5";
const GJ = "24BBBBB1111B1Z5";

describe("supplier invoice GST place of supply (audit M12)", () => {
  it("reads the company state from settings, the company GSTIN, or a single plant state", () => {
    expect(gstStateCode("27")).toBe("27");
    expect(gstStateCode("Gujarat")).toBe("24");
    expect(gstStateCode("GJ")).toBe("24");
    expect(gstStateCode("XX")).toBeNull();
    expect(companyGstState({ companyStateCode: "24" })).toBe("24");
    expect(companyGstState({ companyGstin: GJ })).toBe("24");
    expect(companyGstState({}, ["TN", "TN", null])).toBe("33");
    expect(companyGstState({}, ["TN", "KA"])).toBeNull(); // ambiguous: not guessed
    expect(companyGstState({}, [])).toBeNull();
  });

  it("accepts GST for any intra-state supply, not only Maharashtra", () => {
    const base = { gst: 180, companyGstin: GJ, licenseNo: "CLRA/1" };
    expect(supplierGstProblem({ ...base, companyState: "24", supplierGstin: GJ })).toBeNull();
    expect(supplierGstProblem({ ...base, companyState: "24", supplierGstin: MH })).toMatch(/registered in state 27.*state 24/);
    expect(supplierGstProblem({ ...base, companyState: "27", companyGstin: MH, supplierGstin: MH })).toBeNull();
  });

  it("explains what is missing, and lets zero-GST invoices through", () => {
    expect(supplierGstProblem({ gst: 0, companyState: null })).toBeNull();
    expect(supplierGstProblem({ gst: 1, companyState: "24", supplierGstin: GJ, licenseNo: "L" })).toMatch(/company GSTIN/);
    expect(supplierGstProblem({ gst: 1, companyState: "24", companyGstin: GJ, supplierGstin: GJ })).toMatch(/labour licence/);
    expect(supplierGstProblem({ gst: 1, companyState: "24", companyGstin: GJ, licenseNo: "L" })).toMatch(/provider's GSTIN/);
    expect(supplierGstProblem({ gst: 1, companyState: "24", companyGstin: GJ, licenseNo: "L", supplierGstin: "BAD" })).toMatch(/^Provider GSTIN/);
    expect(supplierGstProblem({ gst: 1, companyState: null, companyGstin: GJ, licenseNo: "L", supplierGstin: GJ })).toMatch(/GST state/);
  });

  it("splits the PDF tax by the real states", () => {
    expect(isIntraStateSupply("24", GJ)).toBe(true);
    expect(isIntraStateSupply("27", GJ)).toBe(false);
    expect(isIntraStateSupply(null, GJ)).toBe(true);
  });
});
