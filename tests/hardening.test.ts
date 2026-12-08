import { describe, expect, it } from "vitest";
import {
  computeLateArrival,
  computePayroll,
  effectiveLateMinutes,
  graceMinutesForShift,
  parseHHMM,
  shiftWindow,
  DEFAULT_LATE_RULES,
  DEFAULT_PAYROLL_RULES,
} from "../src/lib/rules";
import { amountInWordsINR } from "../src/lib/billing";
import { tallyDate } from "../src/lib/tally-xml";
import { escapeCsvCell } from "../src/lib/client";
import { parsePagination, paginationMeta } from "../src/lib/validation";
import {
  isValidTimeZone,
  sanitizeTimeZone,
  todayISO,
  zonedDateTimeToUtc,
} from "../src/lib/utils";

describe("parseHHMM validation", () => {
  it("rejects out-of-range times instead of silently computing nonsense", () => {
    for (const bad of ["99:99", "24:00", "12:60", "9:00", "abc", ""]) {
      expect(() => parseHHMM(bad)).toThrow(RangeError);
    }
  });
});

describe("overnight late arrival", () => {
  const win = shiftWindow("22:00", "06:00");

  it("unwraps a post-midnight check-in for overnight shifts", () => {
    // 00:30 next day for a 22:00 start = 150 minutes late.
    const checkIn = new Date(Date.UTC(2026, 0, 6, 0, 30));
    const r = computeLateArrival(parseHHMM("22:00"), checkIn, DEFAULT_LATE_RULES, 0, "UTC", win.end);
    expect(r.lateMinutes).toBe(150);
    expect(r.isLate).toBe(true);
  });

  it("does not flag an early-evening arrival before the overnight start", () => {
    const checkIn = new Date(Date.UTC(2026, 0, 5, 21, 30));
    const r = computeLateArrival(parseHHMM("22:00"), checkIn, DEFAULT_LATE_RULES, 0, "UTC", win.end);
    expect(r.lateMinutes).toBe(0);
    expect(r.isLate).toBe(false);
  });
});

describe("grace helpers", () => {
  it("prefers the per-shift grace and falls back to the company default", () => {
    expect(graceMinutesForShift(5, 10)).toBe(5);
    expect(graceMinutesForShift(null, 10)).toBe(10);
    expect(graceMinutesForShift(undefined, 10)).toBe(10);
    expect(graceMinutesForShift(0, 10)).toBe(0);
  });

  it("floors effective late minutes at zero", () => {
    expect(effectiveLateMinutes(5, 10)).toBe(0);
    expect(effectiveLateMinutes(25, 10)).toBe(15);
  });
});

describe("payroll net pay floor", () => {
  it("never returns a negative net pay", () => {
    const r = computePayroll({
      basic: 20000,
      gross: 32600,
      components: [
        { code: "HRA", name: "HRA", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 },
        { code: "CONV", name: "Conveyance", type: "EARNING", calcType: "FIXED", value: 1600 },
        { code: "SPL", name: "Special", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 15 },
      ],
      presentDays: 24,
      paidLeaveDays: 2,
      lopDays: 0,
      otMinutes: 0,
      otMultiplier: 1.5,
      lateDeduction: 999_999,
      rules: { ...DEFAULT_PAYROLL_RULES, countryPreset: "NONE" },
    });
    expect(r.netPay).toBe(0);
  });
});

describe("amountInWordsINR paise rounding", () => {
  it("carries rounded-up paise into rupees instead of printing undefined", () => {
    expect(amountInWordsINR(2.996)).toBe("Three Rupees Only");
    expect(amountInWordsINR(0.995)).toBe("One Rupee Only");
  });
});

describe("tallyDate", () => {
  it("formats UTC calendar dates stable for @db.Date values", () => {
    expect(tallyDate(new Date(Date.UTC(2026, 11, 8)))).toBe("20261208");
    expect(tallyDate("2026-01-05T00:00:00.000Z")).toBe("20260105");
  });
});

describe("CSV formula injection guard", () => {
  it("neutralises leading formula characters", () => {
    expect(escapeCsvCell("=2+5+cmd")).toBe("\"'=2+5+cmd\"");
    expect(escapeCsvCell("+2+2")).toBe("\"'+2+2\"");
    expect(escapeCsvCell("@SUM(A1)")).toBe("\"'@SUM(A1)\"");
    expect(escapeCsvCell("-5")).toBe("\"'-5\"");
  });

  it("quotes normally and doubles embedded quotes", () => {
    expect(escapeCsvCell("Acme Ltd")).toBe("\"Acme Ltd\"");
    expect(escapeCsvCell('a"b')).toBe("\"a\"\"b\"");
    expect(escapeCsvCell(null)).toBe("\"\"");
    expect(escapeCsvCell(42)).toBe("\"42\"");
  });
});

describe("pagination helpers", () => {
  const url = (qs: string) => new URL(`http://localhost/api?${qs}`);

  it("applies defaults when params are absent", () => {
    expect(parsePagination(url(""), { defaultPageSize: 100, maxPageSize: 200 })).toEqual({
      page: 1, pageSize: 100, skip: 0, take: 100,
    });
  });

  it("computes skip/take for explicit pages", () => {
    expect(parsePagination(url("page=3&pageSize=50"), { defaultPageSize: 100, maxPageSize: 200 })).toEqual({
      page: 3, pageSize: 50, skip: 100, take: 50,
    });
  });

  it("rejects invalid pagination instead of clamping silently", () => {
    const opts = { defaultPageSize: 100, maxPageSize: 200 };
    expect(parsePagination(url("page=0"), opts)).toBeNull();
    expect(parsePagination(url("pageSize=0"), opts)).toBeNull();
    expect(parsePagination(url("pageSize=201"), opts)).toBeNull();
    expect(parsePagination(url("page=1.5"), opts)).toBeNull();
    expect(parsePagination(url("page=abc"), opts)).toBeNull();
  });

  it("builds pagination meta with at least one page", () => {
    expect(paginationMeta(95, 1, 50)).toEqual({ page: 1, pageSize: 50, total: 95, totalPages: 2 });
    expect(paginationMeta(0, 1, 50).totalPages).toBe(1);
  });
});

describe("timezone safety", () => {
  it("validates IANA names and sanitizes bad stored values to UTC", () => {
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(sanitizeTimeZone("Asia/Kolkata")).toBe("Asia/Kolkata");
    expect(sanitizeTimeZone("Bogus/Zone")).toBe("UTC");
    expect(sanitizeTimeZone(undefined)).toBe("UTC");
    expect(sanitizeTimeZone(null)).toBe("UTC");
  });

  it("todayISO does not throw on an invalid timezone", () => {
    const d = new Date("2026-01-05T12:00:00.000Z");
    expect(todayISO(d, "Bogus/Zone")).toBe("2026-01-05");
  });

  it("converts wall-clock times across DST offsets", () => {
    // January: New York is EST (UTC−5) → 09:00 local = 14:00Z.
    expect(zonedDateTimeToUtc("2026-01-15", "09:00", "America/New_York")?.toISOString())
      .toBe("2026-01-15T14:00:00.000Z");
    // July: New York is EDT (UTC−4) → 09:00 local = 13:00Z.
    expect(zonedDateTimeToUtc("2026-07-15", "09:00", "America/New_York")?.toISOString())
      .toBe("2026-07-15T13:00:00.000Z");
    // Kolkata has no DST: 09:00 IST = 03:30Z.
    expect(zonedDateTimeToUtc("2026-01-15", "09:00", "Asia/Kolkata")?.toISOString())
      .toBe("2026-01-15T03:30:00.000Z");
  });

  it("returns null for invalid date/time input", () => {
    expect(zonedDateTimeToUtc("2026-13-01", "09:00", "UTC")).toBeNull();
    expect(zonedDateTimeToUtc("2026-01-15", "25:00", "UTC")).toBeNull();
  });
});
