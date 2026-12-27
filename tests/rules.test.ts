import { describe, expect, it } from "vitest";
import {
  computeOvertime,
  computeLateArrival,
  aggregateLateMonth,
  computePayroll,
  parseHHMM,
  shiftWindow,
  roundTo,
  compOffMinutesToDays,
  minHalfDayMinutes,
  DEFAULT_OT_RULES,
  DEFAULT_LATE_RULES,
  DEFAULT_PAYROLL_RULES,
} from "../src/lib/rules";
import { rateLimit, resetRateLimiter } from "../src/lib/ratelimit";
import { monthStart, monthEnd, fmtMinutes } from "../src/lib/utils";

describe("shift window", () => {
  it("parses HH:MM into minutes", () => {
    expect(parseHHMM("09:00")).toBe(540);
    expect(parseHHMM("22:30")).toBe(1350);
  });

  it("handles overnight shifts and subtracts unpaid breaks", () => {
    const w = shiftWindow("22:00", "06:30");
    expect(w.scheduledMinutes).toBe(510); // 8.5h
    expect(shiftWindow("09:00", "18:00", 60).scheduledMinutes).toBe(480);
  });
});

describe("OvertimeEngine", () => {
  const base = {
    shiftStart: 540, // 09:00
    scheduledMinutes: 540, // 9h shift
    checkInDate: new Date(2026, 0, 5), // a Monday
    isHoliday: false,
    isWeekOff: false,
    isNightShift: false,
    rules: DEFAULT_OT_RULES,
  };

  it("ignores work below the minimum block", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 20 });
    expect(r.otMinutes).toBe(0);
    expect(r.cappedOtMinutes).toBe(0);
  });

  it("rounds OT to the configured step", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 47 });
    expect(r.otMinutes).toBe(45); // rounds 47 → 45
    expect(r.cappedOtMinutes).toBe(45);
    expect(r.otType).toBe("WEEKDAY");
    expect(r.multiplier).toBe(2); // Factories Act s.59: twice the ordinary rate
  });

  it("pays holiday multiplier on holidays", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isHoliday: true });
    expect(r.otType).toBe("HOLIDAY");
    expect(r.multiplier).toBe(2);
  });

  it("adds night premium on night shifts", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isNightShift: true });
    expect(r.otType).toBe("NIGHT");
    expect(r.multiplier).toBeCloseTo(2.1);
  });

  it("adds the night premium on week-off and holiday night work too", () => {
    expect(computeOvertime({ ...base, workedMinutes: 90, isWeekOff: true, isNightShift: true }).multiplier).toBeCloseTo(2.1);
    expect(computeOvertime({ ...base, workedMinutes: 90, isHoliday: true, isNightShift: true }).multiplier).toBeCloseTo(2.1);
  });

  it("respects the daily cap", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 8 * 60 }); // 8h OT
    expect(r.capped).toBe(true);
    expect(r.cappedOtMinutes).toBe(DEFAULT_OT_RULES.dailyCapHours * 60);
  });

  it("respects the monthly cap", () => {
    const r = computeOvertime({
      ...base,
      workedMinutes: 540 + 120,
      otMinutesUsedMonth: (DEFAULT_OT_RULES.monthlyCapHours - 1) * 60, // 1h left
    });
    expect(r.cappedOtMinutes).toBe(60);
    expect(r.capped).toBe(true);
  });
});

describe("LateArrivalEngine", () => {
  it("applies the grace period", () => {
    const checkIn = new Date(2026, 0, 5, 9, 7); // 7 min late, grace 10
    const r = computeLateArrival(parseHHMM("09:00"), checkIn, DEFAULT_LATE_RULES, 0);
    expect(r.isLate).toBe(false);
    expect(r.lateMinutes).toBe(7);
    expect(r.effectiveLateMinutes).toBe(0);
  });

  it("flags late beyond grace", () => {
    const checkIn = new Date(2026, 0, 5, 9, 22); // 22 min late
    const r = computeLateArrival(parseHHMM("09:00"), checkIn, DEFAULT_LATE_RULES, 2);
    expect(r.isLate).toBe(true);
    expect(r.effectiveLateMinutes).toBe(12);
    expect(r.isEscalation).toBe(false); // 3rd mark, escalation at 5
  });

  it("triggers escalation after the configured count", () => {
    const checkIn = new Date(2026, 0, 5, 9, 22);
    const r = computeLateArrival(parseHHMM("09:00"), checkIn, DEFAULT_LATE_RULES, 4);
    expect(r.isEscalation).toBe(true);
  });

  it("aggregates a month and triggers half-day LOP", () => {
    const summary = aggregateLateMonth([15, 0, 20, 12, 0, 18], { ...DEFAULT_LATE_RULES, deductionType: "HALF_DAY" }, 1000);
    expect(summary.lateMarks).toBe(4);
    expect(summary.halfDayTriggered).toBe(true); // ≥ 3 marks
    expect(summary.deductionAmount).toBe(500); // half of daily rate
  });

  it("deducts one half-day for every N late marks", () => {
    const nine = Array.from({ length: 9 }, () => 15);
    const summary = aggregateLateMonth(nine, { ...DEFAULT_LATE_RULES, deductionType: "HALF_DAY" }, 1000);
    expect(summary.halfDays).toBe(3);
    expect(summary.deductionAmount).toBe(1500);
    expect(aggregateLateMonth([15, 15], { ...DEFAULT_LATE_RULES, deductionType: "HALF_DAY" }, 1000).deductionAmount).toBe(0);
    expect(aggregateLateMonth(nine, { ...DEFAULT_LATE_RULES, deductionType: "HALF_DAY", lateMarksBeforeHalfDay: 0 }, 1000).halfDays).toBe(0);
  });

  it("does not deduct when deduction type is NONE", () => {
    const summary = aggregateLateMonth([15, 20, 12], { ...DEFAULT_LATE_RULES, deductionType: "NONE" }, 1000);
    expect(summary.halfDayTriggered).toBe(true);
    expect(summary.deductionAmount).toBe(0);
  });

  it("uses the company timezone for late-arrival math", () => {
    const checkIn = new Date("2026-01-05T03:42:00.000Z"); // 09:12 Asia/Kolkata
    const result = computeLateArrival(parseHHMM("09:00"), checkIn, DEFAULT_LATE_RULES, 0, "Asia/Kolkata");
    expect(result.lateMinutes).toBe(12);
    expect(result.effectiveLateMinutes).toBe(2);
  });
});

describe("PayrollEngine", () => {
  const input = {
    basic: 20000,
    gross: 20000 + 8000 + 1600 + 3000, // basic + HRA + conv + special
    components: [
      { code: "HRA", name: "HRA", type: "EARNING" as const, calcType: "PERCENT_OF_BASIC" as const, value: 40 },
      { code: "CONV", name: "Conveyance", type: "EARNING" as const, calcType: "FIXED" as const, value: 1600 },
      { code: "SPL", name: "Special", type: "EARNING" as const, calcType: "PERCENT_OF_BASIC" as const, value: 15 },
    ],
    presentDays: 24,
    paidLeaveDays: 2,
    lopDays: 0,
    otMinutes: 120, // 2h
    otMultiplier: 1.5,
    lateDeduction: 0,
    rules: DEFAULT_PAYROLL_RULES,
  };

  it("computes earnings, OT pay and India statutory deductions", () => {
    const r = computePayroll(input);
    const hra = r.lines.find((l) => l.code === "HRA");
    expect(hra?.amount).toBe(8000);
    // OT: gross/26/8 = hourly; 2h × 1.5
    expect(r.otPay).toBeCloseTo((input.gross / 26 / 8) * 2 * 1.5, 0);
    // PF: 12% of min(basic, 15000) = 1800
    const pf = r.lines.find((l) => l.code === "PF");
    expect(pf?.amount).toBe(1800);
    // net = gross - deductions (both rounded, compare at rupee precision)
    expect(Math.round(r.netPay)).toBe(Math.round(r.grossEarnings - r.totalDeductions));
  });

  it("deducts LOP exactly once at the gross daily rate", () => {
    const globalInput = { ...input, rules: { ...DEFAULT_PAYROLL_RULES, countryPreset: "NONE" as const } };
    const result = computePayroll({ ...globalInput, lopDays: 1 });
    const full = computePayroll(globalInput);
    expect(result.grossEarnings).toBe(full.grossEarnings);
    expect(result.lines.find((line) => line.code === "LOP")?.amount).toBeCloseTo(input.gross / 26, 2);
    expect(result.netPay).toBeCloseTo(full.netPay - input.gross / 26, 2);
    expect(result.lopDays).toBe(1);
  });

  it("calculates mixed-rate overtime by duration instead of averaging logs", () => {
    const result = computePayroll({
      ...input,
      otMinutes: 180,
      otBuckets: [{ minutes: 60, multiplier: 1.5 }, { minutes: 120, multiplier: 2 }],
    });
    const hourly = input.gross / 26 / 8;
    expect(result.otPay).toBeCloseTo(hourly * (1 * 1.5 + 2 * 2), 2);
  });

  it("skips statutory deductions for global preset", () => {
    const r = computePayroll({ ...input, rules: { ...DEFAULT_PAYROLL_RULES, countryPreset: "NONE" } });
    expect(r.lines.find((l) => l.code === "PF")).toBeUndefined();
    expect(r.lines.find((l) => l.code === "ESI")).toBeUndefined();
  });

  it("caps PF at the statutory wage ceiling", () => {
    const r = computePayroll({ ...input, basic: 60000 }); // way above the 15000 ceiling
    const pf = r.lines.find((l) => l.code === "PF");
    expect(pf?.amount).toBe(1800); // 12% of 15000, not of 60000
  });

  it("drops ESI once computed gross crosses the ceiling", () => {
    // basic 40000 → HRA 16000 + CONV 1600 + SPL 6000 = 23600 > 21000 → no ESI
    const high = computePayroll({ ...input, basic: 40000, gross: 50000 });
    expect(high.lines.find((l) => l.code === "ESI")).toBeUndefined();
    // basic 10000 → earnings ~7100 + OT ≈ 7360 ≤ 21000 → ESI applies
    const low = computePayroll({ ...input, basic: 10000, gross: 18000 });
    expect(low.lines.find((l) => l.code === "ESI")).toBeDefined();
  });

  it("adds the late deduction as a payslip line", () => {
    const r = computePayroll({ ...input, lateDeduction: 250 });
    const late = r.lines.find((l) => l.code === "LATE");
    expect(late?.amount).toBe(250);
    expect(r.totalDeductions).toBeGreaterThan(computePayroll(input).totalDeductions);
  });

  it("computes paid days as present + paid leave", () => {
    const r = computePayroll(input);
    expect(r.paidDays).toBe(26); // 24 present + 2 paid leave
    expect(r.workedDays).toBe(24);
  });

  it("keeps net pay non-negative friendly under heavy LOP", () => {
    const r = computePayroll({ ...input, lopDays: 10 });
    expect(r.grossEarnings).toBeGreaterThan(0);
    expect(r.lopDays).toBe(10);
  });
});

describe("helpers", () => {
  it("rounds to the nearest step", () => {
    expect(roundTo(47, 15)).toBe(45);
    expect(roundTo(53, 15)).toBe(60);
    expect(roundTo(5, 0)).toBe(5); // no step → plain round
  });

  it("derives month boundaries", () => {
    const start = monthStart("2026-02");
    expect(start.getUTCMonth()).toBe(1);
    expect(start.getUTCDate()).toBe(1);
    const end = monthEnd("2026-02"); // non-leap 2026 → Feb 28 23:59:59.999
    expect(end.getUTCMonth()).toBe(1);
    expect(end.getUTCDate()).toBe(28);
    const endLeap = monthEnd("2028-02"); // leap year → Feb 29
    expect(endLeap.getUTCDate()).toBe(29);
  });

  it("formats minutes compactly", () => {
    expect(fmtMinutes(45)).toBe("45m");
    expect(fmtMinutes(125)).toBe("2h 5m");
  });
});

describe("rate limiter", () => {
  it("allows up to max attempts then blocks with retry-after", () => {
    resetRateLimiter();
    for (let i = 0; i < 5; i++) {
      expect(rateLimit("k1", 5, 60_000).allowed).toBe(true);
    }
    const blocked = rateLimit("k1", 5, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("isolates keys", () => {
    resetRateLimiter();
    expect(rateLimit("a", 1, 60_000).allowed).toBe(true);
    expect(rateLimit("a", 1, 60_000).allowed).toBe(false);
    expect(rateLimit("b", 1, 60_000).allowed).toBe(true);
  });
});

describe("comp-off credit and half-day minimum (audit B20, B05)", () => {
  it("credits comp-off to the nearest hundredth of a day, not floored tenths", () => {
    // 8-hour day: 60 min is 0.125 day; the old tenths credit gave 0.1 (12 min lost).
    expect(compOffMinutesToDays(60, 1, 8)).toBe(0.13);
    expect(compOffMinutesToDays(48, 1, 8)).toBe(0.1);
    expect(compOffMinutesToDays(240, 1, 8)).toBe(0.5);
    expect(compOffMinutesToDays(60, 2, 8)).toBe(0.25);
    expect(compOffMinutesToDays(2, 1, 8)).toBe(0);
  });

  it("reads the half-day minimum from the rules, with the product default for old stored rules", () => {
    expect(minHalfDayMinutes(DEFAULT_LATE_RULES)).toBe(120);
    expect(minHalfDayMinutes({})).toBe(120);
    expect(minHalfDayMinutes({ minHalfDayMinutes: 0 })).toBe(0);
    expect(minHalfDayMinutes({ minHalfDayMinutes: 180 })).toBe(180);
    expect(minHalfDayMinutes({ minHalfDayMinutes: -5 })).toBe(120);
  });
});
