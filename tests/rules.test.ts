import { describe, expect, it } from "vitest";
import {
  computeOvertime,
  computeLateArrival,
  aggregateLateMonth,
  computePayroll,
  parseHHMM,
  shiftWindow,
  DEFAULT_OT_RULES,
  DEFAULT_LATE_RULES,
  DEFAULT_PAYROLL_RULES,
} from "../src/lib/rules";

describe("shift window", () => {
  it("parses HH:MM into minutes", () => {
    expect(parseHHMM("09:00")).toBe(540);
    expect(parseHHMM("22:30")).toBe(1350);
  });

  it("handles overnight shifts", () => {
    const w = shiftWindow("22:00", "06:30");
    expect(w.scheduledMinutes).toBe(510); // 8.5h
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
    expect(r.multiplier).toBe(1.5);
  });

  it("pays holiday multiplier on holidays", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isHoliday: true });
    expect(r.otType).toBe("HOLIDAY");
    expect(r.multiplier).toBe(2);
  });

  it("adds night premium on night shifts", () => {
    const r = computeOvertime({ ...base, workedMinutes: 540 + 90, isNightShift: true });
    expect(r.otType).toBe("NIGHT");
    expect(r.multiplier).toBeCloseTo(1.6);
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
    const summary = aggregateLateMonth([15, 0, 20, 12, 0, 18], DEFAULT_LATE_RULES, 1000);
    expect(summary.lateMarks).toBe(4);
    expect(summary.halfDayTriggered).toBe(true); // ≥ 3 marks
    expect(summary.deductionAmount).toBe(500); // half of daily rate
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

  it("applies LOP proportionally", () => {
    const r = computePayroll({ ...input, lopDays: 1 });
    const full = computePayroll(input);
    expect(r.grossEarnings).toBeLessThan(full.grossEarnings);
    expect(r.lopDays).toBe(1);
  });

  it("skips statutory deductions for global preset", () => {
    const r = computePayroll({ ...input, rules: { ...DEFAULT_PAYROLL_RULES, countryPreset: "NONE" } });
    expect(r.lines.find((l) => l.code === "PF")).toBeUndefined();
    expect(r.lines.find((l) => l.code === "ESI")).toBeUndefined();
  });
});
