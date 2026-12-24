import { describe, expect, it, vi } from "vitest";

// The model client: capture exactly what would leave the server.
const sent = vi.hoisted(() => ({ bodies: [] as { messages: { role: string; content: string }[] }[], reply: "" }));
vi.mock("z-ai-web-dev-sdk", () => ({
  default: {
    create: async () => ({
      chat: { completions: { create: async (body: { messages: { role: string; content: string }[] }) => { sent.bodies.push(body); return { choices: [{ message: { content: sent.reply } }] }; } } },
    }),
  },
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { Pseudonymiser } from "../src/lib/ai-privacy";
import { aiComplete, assistantScope, assistantSuggestions } from "../src/lib/ai";

describe("Pseudonymiser", () => {
  it("replaces registered people and structured identifiers and maps them back", () => {
    const p = new Pseudonymiser();
    const priya = p.addPerson({ name: "Priya Sharma", code: "EMP0042", email: "priya@acme.example", phone: "+91 98765 43210" });
    expect(priya).toEqual({ name: "[PERSON_1]", code: "[EMP_1]" });
    const text = "Priya  sharma (EMP0042, priya@ACME.example, 9876543210) PAN ABCDE1234F, Aadhaar 2345 6789 0123, account 123456789012345, IFSC HDFC0001234, other x.y@z.example";
    const scrubbed = p.scrub(text);
    for (const secret of ["Priya", "sharma", "EMP0042", "priya@", "9876543210", "ABCDE1234F", "2345 6789 0123", "123456789012345", "HDFC0001234", "x.y@z.example"]) {
      expect(scrubbed.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    expect(scrubbed).toContain("[PERSON_1]");
    expect(scrubbed).toContain("[EMP_1]");
    expect(scrubbed).toMatch(/\[EMAIL_1\].*\[PHONE_1\].*\[PAN_1\].*\[AADHAAR_1\].*\[ACCOUNT_1\].*\[IFSC_1\].*\[EMAIL_2\]/);
    // Same value, same placeholder; restore gives the user the real values.
    expect(p.scrub("call 98765-43210")).toBe("call [PHONE_1]");
    expect(p.restore("Ask [PERSON_1] ([EMP_1]) on [PHONE_1] or PAN_1")).toBe("Ask Priya Sharma (EMP0042) on +91 98765 43210 or ABCDE1234F");
    expect(p.restore("[PERSON_9] is unknown")).toBe("[PERSON_9] is unknown");
  });

  it("keeps ordinary numbers and words, and never gives two people one placeholder", () => {
    const p = new Pseudonymiser();
    p.addPerson({ name: "Rahul Verma", code: "E1" }); // short code: not matched in free text
    p.addPerson({ name: "Rahul Verma", code: "EMP-77" }); // same name, different person
    expect(p.scrub("12 present, 3 late, 450 hours, 2026-12-24, E1")).toBe("12 present, 3 late, 450 hours, 2026-12-24, E1");
    expect(p.scrub("Rahul Verma and EMP-77")).toBe("[PERSON_1] and [EMP_2]");
    expect(p.restore("[EMP_2]")).toBe("EMP-77");
    // An explicit row token never collides with a registered person.
    const row = p.token("PERSON", "Al", "row:Al");
    expect(row).not.toBe("[PERSON_1]");
    expect(p.restore(row)).toBe("Al");
  });
});

describe("aiComplete with a pseudonymiser", () => {
  it("sends no personal data to the model and restores the reply", async () => {
    const p = new Pseudonymiser();
    p.addPerson({ name: "Anita Desai", code: "PL-0007", email: "anita@x.example", phone: "9123456789" });
    sent.reply = "[PERSON_1] ([EMP_1]) has 2 days left; reach her at [EMAIL_1].";
    const reply = await aiComplete({
      system: "Facts: Anita Desai PL-0007 has 2 days of leave left",
      messages: [{ role: "user", content: "How much leave does anita desai have? Her phone is 9123456789, PAN ZZZZZ9999Z" }],
      pseudonymiser: p,
    });
    const wire = JSON.stringify(sent.bodies.at(-1));
    for (const secret of ["Anita", "Desai", "PL-0007", "9123456789", "ZZZZZ9999Z", "anita@x.example"]) expect(wire.toLowerCase()).not.toContain(secret.toLowerCase());
    expect(wire).toContain("[PERSON_1]");
    expect(wire).toContain("placeholders");
    expect(reply).toBe("Anita Desai (PL-0007) has 2 days left; reach her at anita@x.example.");
  });
});

describe("assistant suggestions", () => {
  it("offers chips per snapshot: managers get their team approvals, never company-wide questions", () => {
    expect(assistantScope("ADMIN")).toBe("company");
    expect(assistantScope("HR")).toBe("company");
    expect(assistantScope("MANAGER")).toBe("team");
    expect(assistantScope("EMPLOYEE")).toBe("personal");
    expect(assistantSuggestions("team")).toContain("What needs my approval?");
    expect(assistantSuggestions("team").join(" ")).not.toMatch(/absent today|each department|overtime is logged/);
    expect(assistantSuggestions("personal").join(" ")).not.toMatch(/approval|department/);
    // The old chip asked for per-department late marks, which no snapshot carries.
    expect(assistantSuggestions("company").join(" ")).not.toMatch(/most late marks/);
  });
});
