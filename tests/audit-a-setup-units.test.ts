import { describe, expect, it } from "vitest";
import { isTopFocusTrap, popFocusTrap, pushFocusTrap } from "../src/lib/focus-trap-stack";
import { letterDate } from "../src/lib/letters";
import { dateOfBirthCheck, bankAccountSchema } from "../src/app/api/employees/_lib";

/** Minimal stand-in for an element: only `contains` is used by the trap stack. */
function node(parent?: FakeNode): FakeNode {
  const self: FakeNode = { parent, contains: (other) => { for (let n: FakeNode | undefined = other; n; n = n.parent) if (n === self) return true; return false; } };
  return self;
}
interface FakeNode { parent?: FakeNode; contains: (other: FakeNode) => boolean }
const el = (n: FakeNode) => n as unknown as Pick<HTMLElement, "contains">;

describe("focus trap stack (A12)", () => {
  it("lets only the innermost trap act and hands control back when it closes", () => {
    const outer = node();
    const inner = node(outer);
    pushFocusTrap(el(outer));
    expect(isTopFocusTrap(el(outer))).toBe(true);
    pushFocusTrap(el(inner));
    expect(isTopFocusTrap(el(inner))).toBe(true);
    expect(isTopFocusTrap(el(outer))).toBe(false);
    popFocusTrap(el(inner));
    expect(isTopFocusTrap(el(outer))).toBe(true);
    popFocusTrap(el(outer));
    expect(isTopFocusTrap(el(outer))).toBe(false);
  });

  it("keeps a nested dialog on top when its enclosing dialog registers later (child effects run first)", () => {
    const outer = node();
    const inner = node(outer);
    pushFocusTrap(el(inner));
    pushFocusTrap(el(outer));
    expect(isTopFocusTrap(el(inner))).toBe(true);
    popFocusTrap(el(inner));
    expect(isTopFocusTrap(el(outer))).toBe(true);
    popFocusTrap(el(outer));
  });
});

describe("letter dates (A18)", () => {
  it("formats ISO dates and Date objects as 26 Dec 2026, without locale differences", () => {
    expect(letterDate("2026-12-26")).toBe("26 Dec 2026");
    expect(letterDate(new Date("2027-09-05T00:00:00Z"))).toBe("05 Sep 2027");
  });
});

describe("employee bank account and date of birth (A4, A5)", () => {
  it("accepts 9 to 18 digits, ignoring spaces and dashes, and refuses the rest", () => {
    expect(bankAccountSchema.parse(" 1234-5678 90 ")).toBe("1234567890");
    expect(bankAccountSchema.safeParse("12345678").success).toBe(false);
    expect(bankAccountSchema.safeParse("1234567890123456789").success).toBe(false);
    expect(bankAccountSchema.safeParse("ACC12345678").success).toBe(false);
  });

  it("refuses impossible dates of birth and warns for a minor at joining", () => {
    expect(dateOfBirthCheck("2027-01-01", "2026-12-01", "2026-12-26").error).toMatch(/future/);
    expect(dateOfBirthCheck("1890-01-01", "2026-12-01", "2026-12-26").error).toMatch(/1900/);
    expect(dateOfBirthCheck("2026-12-02", "2026-12-01", "2026-12-26").error).toMatch(/before the date of joining/);
    const minor = dateOfBirthCheck("2010-06-01", "2026-12-01", "2026-12-26");
    expect(minor.error).toBeUndefined();
    expect(minor.warning).toMatch(/under 18|16/);
    expect(dateOfBirthCheck("1990-06-01", "2026-12-01", "2026-12-26")).toEqual({});
  });
});
