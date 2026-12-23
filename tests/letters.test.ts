import { describe, expect, it } from "vitest";
import { missingVars, placeholdersOf, renderTemplate } from "@/lib/letters";

describe("letter templates", () => {
  const body = "Dear {{name}},\nYour joining date is {{ joiningDate }}. Ref {{refNo}}. Again {{name}}.";

  it("lists placeholders once, in order", () => {
    expect(placeholdersOf(body)).toEqual(["name", "joiningDate", "refNo"]);
  });

  it("reports missing and empty values", () => {
    expect(missingVars(body, { name: "Asha", joiningDate: "" })).toEqual(["joiningDate", "refNo"]);
  });

  it("renders every placeholder and refuses an incomplete letter", () => {
    expect(renderTemplate(body, { name: "Asha", joiningDate: "2026-01-05", refNo: "OFFER/2026/0001" }))
      .toBe("Dear Asha,\nYour joining date is 2026-01-05. Ref OFFER/2026/0001. Again Asha.");
    expect(() => renderTemplate(body, { name: "Asha" })).toThrow(/joiningDate, refNo/);
    expect(renderTemplate(body, { name: "Asha" }, { strict: false })).toBe("Dear Asha,\nYour joining date is . Ref . Again Asha.");
  });

  it("keeps numbers and leaves non-placeholder braces alone", () => {
    expect(renderTemplate("CTC {{ctc}} {not} {{ 1bad }}", { ctc: 360000 })).toBe("CTC 360000 {not} {{ 1bad }}");
  });
});
