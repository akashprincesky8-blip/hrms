import { describe, expect, it, vi } from "vitest";
import {
  addCalendarDays,
  cn,
  currentMonth,
  fmtDate,
  fmtInstantDate,
  fmtMoney,
  fmtTime,
  minutesBetween,
  minutesInTimeZone,
  monthStart,
  weekdayInTimeZone,
  weekStart,
} from "../src/lib/utils";
import { computeOvertime, isWeekOff, DEFAULT_OT_RULES } from "../src/lib/rules";
import { logError, logInfo } from "../src/lib/logger";

describe("calendar helpers", () => {
  it("weekStart returns the Monday of the containing week", () => {
    const wed = new Date(Date.UTC(2026, 0, 7));
    expect(weekStart(wed).toISOString().slice(0, 10)).toBe("2026-01-05");
    const sun = new Date(Date.UTC(2026, 0, 4));
    expect(weekStart(sun).toISOString().slice(0, 10)).toBe("2025-12-29");
    const mon = new Date(Date.UTC(2026, 0, 5));
    expect(weekStart(mon).toISOString().slice(0, 10)).toBe("2026-01-05");
  });

  it("addCalendarDays crosses month and year boundaries", () => {
    expect(addCalendarDays(new Date(Date.UTC(2026, 0, 31)), 1).toISOString().slice(0, 10)).toBe("2026-02-01");
    expect(addCalendarDays(new Date(Date.UTC(2026, 0, 1)), -1).toISOString().slice(0, 10)).toBe("2025-12-31");
  });

  it("currentMonth respects the timezone calendar date", () => {
    const instant = new Date("2026-01-01T02:00:00.000Z");
    expect(currentMonth(instant, "America/New_York")).toBe("2025-12");
    expect(currentMonth(instant, "UTC")).toBe("2026-01");
  });

  it("minutesInTimeZone and weekdayInTimeZone use the zoned wall clock", () => {
    const instant = new Date("2026-01-05T03:42:00.000Z"); // 09:12 in Kolkata, a Monday
    expect(minutesInTimeZone(instant, "Asia/Kolkata")).toBe(9 * 60 + 12);
    expect(weekdayInTimeZone(instant, "Asia/Kolkata")).toBe(1);
    expect(weekdayInTimeZone(new Date(Date.UTC(2026, 0, 5)))).toBe(1);
  });

  it("monthStart rejects malformed months", () => {
    expect(() => monthStart("2026-13")).toThrow(RangeError);
    expect(() => monthStart("Jan-2026")).toThrow(RangeError);
  });

  it("minutesBetween floors at zero for reversed ranges", () => {
    const a = new Date("2026-01-05T09:00:00Z");
    const b = new Date("2026-01-05T10:30:00Z");
    expect(minutesBetween(a, b)).toBe(90);
    expect(minutesBetween(b, a)).toBe(0);
  });

  it("cn joins truthy class names only", () => {
    expect(cn("a", false, "b", undefined, null)).toBe("a b");
  });

  it("isWeekOff matches the configured weekday", () => {
    const monday = new Date(Date.UTC(2026, 0, 5));
    expect(isWeekOff(monday, 1)).toBe(true);
    expect(isWeekOff(monday, 0)).toBe(false);
  });
});

describe("formatters", () => {
  it("fmtInstantDate shows a timestamp's calendar day in the given zone", () => {
    // 01:30 IST on 12 Dec is still 11 Dec in UTC
    const at = "2026-12-11T20:00:00.000Z";
    expect(fmtDate(at)).toBe("11 Dec 2026");
    expect(fmtInstantDate(at, "Asia/Kolkata")).toBe("12 Dec 2026");
    expect(fmtInstantDate(null)).toBe("—");
  });

  it("fmtDate renders UTC calendar dates and a dash for empty values", () => {
    expect(fmtDate(null)).toBe("—");
    expect(fmtDate(undefined)).toBe("—");
    expect(fmtDate(new Date(Date.UTC(2026, 0, 5)))).toMatch(/Jan/);
    expect(fmtDate(new Date(Date.UTC(2026, 0, 5)))).toContain("2026");
    expect(fmtDate("2026-12-08T00:00:00.000Z")).toMatch(/Dec/);
  });

  it("fmtTime renders a clock time and a dash for empty values", () => {
    expect(fmtTime(null)).toBe("—");
    expect(fmtTime(new Date(Date.UTC(2026, 0, 5, 9, 30)))).toMatch(/\d{1,2}:\d{2}/);
  });

  it("fmtMoney groups in en-IN style and accepts strings", () => {
    expect(fmtMoney(0)).toContain("0");
    expect(fmtMoney("125000")).toContain("1,25,000");
    expect(fmtMoney(32600)).toContain("32,600");
  });
});

describe("overtime engine remaining branches", () => {
  const base = {
    shiftStart: 540,
    scheduledMinutes: 540,
    checkInDate: new Date(2026, 0, 5),
    isHoliday: false,
    isWeekOff: false,
    isNightShift: false,
    rules: DEFAULT_OT_RULES,
  };

  it("pays the week-off multiplier on week-offs", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isWeekOff: true });
    expect(r.otType).toBe("WEEK_OFF");
    expect(r.multiplier).toBe(DEFAULT_OT_RULES.weekOffMultiplier);
  });

  it("holiday takes precedence over week-off and night shift", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isHoliday: true, isWeekOff: true, isNightShift: true });
    expect(r.otType).toBe("HOLIDAY");
    // Night premium applies on top of the holiday rate.
    expect(r.multiplier).toBeCloseTo(DEFAULT_OT_RULES.holidayMultiplier + DEFAULT_OT_RULES.nightShiftExtra);
  });

  it("respects the weekly cap", () => {
    const r = computeOvertime({
      ...base,
      workedMinutes: 540 + 180,
      otMinutesUsedWeek: (DEFAULT_OT_RULES.weeklyCapHours - 1) * 60,
    });
    expect(r.cappedOtMinutes).toBe(60);
    expect(r.capped).toBe(true);
  });

  it("pays nothing when the monthly cap is exhausted", () => {
    const r = computeOvertime({
      ...base,
      workedMinutes: 540 + 120,
      otMinutesUsedMonth: DEFAULT_OT_RULES.monthlyCapHours * 60,
    });
    expect(r.cappedOtMinutes).toBe(0);
  });
});

describe("structured logger", () => {
  it("logError emits one JSON line with scope, message, stack and meta", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      logError("test-scope", new Error("boom"), { companyId: "c1" });
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(String(spy.mock.calls[0][0]));
      expect(parsed.level).toBe("error");
      expect(parsed.scope).toBe("test-scope");
      expect(parsed.message).toBe("boom");
      expect(parsed.stack).toContain("boom");
      expect(parsed.companyId).toBe("c1");
      expect(typeof parsed.time).toBe("string");
    } finally {
      spy.mockRestore();
    }
  });

  it("logError stringifies non-Error values", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      logError("test-scope", "plain failure");
      const parsed = JSON.parse(String(spy.mock.calls[0][0]));
      expect(parsed.message).toBe("plain failure");
      expect(parsed.stack).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("logInfo emits one JSON line", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      logInfo("test-scope", "hello", { n: 2 });
      const parsed = JSON.parse(String(spy.mock.calls[0][0]));
      expect(parsed.level).toBe("info");
      expect(parsed.message).toBe("hello");
      expect(parsed.n).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
