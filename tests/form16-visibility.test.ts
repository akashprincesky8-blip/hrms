import { describe, expect, it } from "vitest";
import { hiddenPartADocuments, isForm16PartACategory } from "../src/lib/form16-visibility";

describe("Form 16 Part A visibility rule", () => {
  it("recognises the reserved Part A label in any case or spacing", () => {
    expect(isForm16PartACategory("Form 16 Part A FY 2025-26")).toBe(true);
    expect(isForm16PartACategory("form16 part-a")).toBe(true);
    expect(isForm16PartACategory("  FORM 16 PART A")).toBe(true);
    expect(isForm16PartACategory("Form 16 Part B")).toBe(false);
    expect(isForm16PartACategory("PAN")).toBe(false);
    expect(isForm16PartACategory(null)).toBe(false);
  });

  it("hides a linked document until every Form 16 that links it is released", () => {
    const docs = [
      { id: "a", category: "Tax certificate" },
      { id: "b", category: "Form 16 Part A FY 2025-26" },
      { id: "c", category: "Form 16 Part A FY 2024-25" },
      { id: "d", category: "PAN" },
      { id: "e", category: "Form 16 Part A FY 2023-24" },
    ];
    const hidden = hiddenPartADocuments(docs, [
      { partADocumentId: "a", status: "DRAFT" },
      { partADocumentId: "c", status: "RELEASED" },
      { partADocumentId: "e", status: "RELEASED" },
      { partADocumentId: "e", status: "WITHDRAWN" },
    ]);
    // a: linked to a draft (category does not matter); b: unattached Part A label;
    // c: released; d: ordinary document; e: also linked to a withdrawn form.
    expect([...hidden].sort()).toEqual(["a", "b", "e"]);
    expect(hiddenPartADocuments(docs, [{ partADocumentId: "a", status: "RELEASED" }]).has("a")).toBe(false);
    expect(hiddenPartADocuments([], []).size).toBe(0);
  });
});
