import { describe, expect, it } from "vitest";
import { z } from "zod";
import { issueMessage } from "../src/lib/validation";

const schema = z.object({
  email: z.string().email(),
  dateOfJoining: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format"),
  name: z.string().min(1),
  gstin: z.string().length(15).optional(),
  lines: z.array(z.object({ qty: z.number().positive() })).optional(),
});
const msg = (input: unknown) => {
  const parsed = schema.safeParse(input);
  return parsed.success ? "ok" : issueMessage(parsed.error, "Invalid");
};
const base = { email: "a@b.co", dateOfJoining: "2026-12-12", name: "A" };

describe("issueMessage", () => {
  it("names a missing field", () => {
    expect(msg({ dateOfJoining: "2026-12-12", name: "A" })).toBe("Email is required");
  });
  it("keeps custom messages and prefixes generic ones with the field label", () => {
    expect(msg({ ...base, dateOfJoining: "12-12-2026" })).toBe("Date of joining: Date must be in YYYY-MM-DD format");
    expect(msg({ ...base, name: "" })).toBe("Name is required");
    expect(msg({ ...base, gstin: "123" })).toMatch(/^GSTIN: /);
  });
  it("uses the innermost field for nested arrays", () => {
    expect(msg({ ...base, lines: [{ qty: 0 }] })).toMatch(/^Qty: /);
  });
  it("does not repeat a label that is already in the message", () => {
    expect(msg({ ...base, email: "bad" })).toBe("Invalid email address");
  });
  it("falls back when there is no issue", () => {
    expect(issueMessage({ issues: [] }, "Invalid data")).toBe("Invalid data");
  });
});
