import { describe, expect, it } from "vitest";
import { publicOrigin, publicUrl } from "@/lib/public-origin";

describe("publicOrigin", () => {
  it("uses WEBAUTHN_ORIGIN when it is set", () => {
    expect(publicOrigin({ WEBAUTHN_ORIGIN: "https://hr.example.com/", WEBAUTHN_RP_ID: "other.example.com" }, "https://localhost:3030/x")).toBe("https://hr.example.com");
  });

  it("falls back to https://<WEBAUTHN_RP_ID>", () => {
    expect(publicOrigin({ WEBAUTHN_RP_ID: " www.hr.example.com " }, "https://localhost:3030/dashboard")).toBe("https://www.hr.example.com");
  });

  it("keeps the request origin without configuration", () => {
    expect(publicOrigin({}, "http://localhost:3100/dashboard?x=1")).toBe("http://localhost:3100");
  });

  it("ignores an unusable configured origin", () => {
    expect(publicOrigin({ WEBAUTHN_ORIGIN: "javascript:alert(1)" }, "http://localhost:3000/")).toBe("http://localhost:3000");
    expect(publicOrigin({ WEBAUTHN_ORIGIN: "not a url" }, "http://localhost:3000/")).toBe("http://localhost:3000");
  });

  it("builds redirect URLs on the public origin, keeping path and query", () => {
    const url = publicUrl("/login", "https://localhost:3030/payroll", { WEBAUTHN_RP_ID: "www.hr.example.com" });
    url.searchParams.set("next", "/payroll");
    expect(url.toString()).toBe("https://www.hr.example.com/login?next=%2Fpayroll");
  });
});
