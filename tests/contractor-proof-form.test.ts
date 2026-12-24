import { describe, expect, it } from "vitest";
import { proofForm, proofUrl } from "../src/lib/contractor-proof";

describe("contractor proof upload body (documents API contract)", () => {
  it("HR links a licence proof for a named provider, with the licence expiry", () => {
    const form = proofForm(new File(["%PDF-1.4"], "clra.pdf", { type: "application/pdf" }), { licenceId: "lic-1" }, { contractorId: "p1", expiry: "2027-03-31" });
    expect(form.get("ownerKind")).toBe("CONTRACTOR");
    expect(form.get("contractorId")).toBe("p1");
    expect(form.get("licenceId")).toBe("lic-1");
    expect(form.get("challanId")).toBeNull();
    expect(form.get("category")).toBe("Licence proof");
    expect(form.get("expiry")).toBe("2027-03-31");
    expect((form.get("file") as File).name).toBe("clra.pdf");
  });

  it("a provider login sends no contractorId (the server takes it from the session)", () => {
    const form = proofForm(new File(["x"], "challan.png"), { challanId: "ch-1" });
    expect(form.get("contractorId")).toBeNull();
    expect(form.get("challanId")).toBe("ch-1");
    expect(form.get("category")).toBe("Challan proof");
    expect(proofUrl("a b")).toBe("/api/documents?id=a%20b");
  });
});
