import { describe, expect, it } from "vitest";
import { isPayrollWorkingDay, paidHalfDayFraction } from "../src/lib/rules";

describe("paid half-day leave", () => {
  it("complements a worked half-day and pays a leave-only half-day", () => {
    expect(paidHalfDayFraction("HALF_DAY", 240)).toBe(0.5);
    expect(paidHalfDayFraction("HALF_DAY", 0)).toBe(0.5);
    expect(paidHalfDayFraction()).toBe(0.5);
  });
  it("does not add leave on top of a full day of work", () => {
    for (const status of ["PRESENT", "LATE", "HOLIDAY"]) expect(paidHalfDayFraction(status, 480)).toBe(0);
  });
});

describe("payroll calendar", () => {
  it("excludes paid holidays and week-offs from both expected days and attendance credit", () => {
    const monday = new Date("2025-01-06T00:00:00Z");
    const sunday = new Date("2025-01-05T00:00:00Z");
    expect(isPayrollWorkingDay(monday, 0, 6, true)).toBe(false);
    expect(isPayrollWorkingDay(monday, 0, 6, false)).toBe(true);
    expect(isPayrollWorkingDay(sunday, 0, 6, false)).toBe(false);
    expect(isPayrollWorkingDay(sunday, 0, 7, false)).toBe(true);
  });
});
