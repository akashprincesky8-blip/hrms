import { describe, expect, it } from "vitest";
import { compensation, remainingLate, assertStatutoryEnabled } from "../src/lib/payroll-inputs";
import {
  computeOvertime,
  DEFAULT_OT_RULES,
  DEFAULT_PAYROLL_RULES,
  netPunchMinutes,
  shiftWindow,
  inOvernightTail,
  isPayrollWorkingDay,
} from "../src/lib/rules";

describe("payroll inputs", () => {
  it("does not invent allowances or accept missing compensation", () => {
    expect(compensation(20000, []).gross).toBe(20000);
    expect(
      compensation(20000, [
        { name: "Basic", code: "BASIC", calcType: "PERCENT_OF_BASIC", value: 100, type: "EARNING" },
      ]).gross,
    ).toBe(20000);
    expect(() => compensation(0, [])).toThrow(/salary/);
    expect(() => compensation(10000, {})).toThrow(/salary/);
  });
  it("uses the frozen shift grace before adjustments", () => {
    const row = { lateMinutes: 12, adjustedMinutes: 0, appliedGraceMinutes: 15, shiftType: { graceMinutes: 3 } };
    expect(remainingLate(row, 5)).toBe(0);
    expect(remainingLate({ ...row, lateMinutes: 90, adjustedMinutes: 30 }, 5)).toBe(45);
    expect(remainingLate({ ...row, appliedGraceMinutes: null }, 5)).toBe(9);
  });
  it("blocks disabled contribution settings in Indian payroll", () => {
    expect(() => assertStatutoryEnabled({ ...DEFAULT_PAYROLL_RULES, pfEmployeeRate: 0 })).toThrow();
    expect(() => assertStatutoryEnabled({ ...DEFAULT_PAYROLL_RULES, countryPreset: "NONE" })).toThrow();
  });
  it("does not generate OT for breaks and treats rest-day work separately", () => {
    const win = shiftWindow("07:00", "15:00", 60);
    const input = {
      shiftStart: win.start,
      scheduledMinutes: win.scheduledMinutes,
      workedMinutes: netPunchMinutes(480, win.scheduledMinutes, 60),
      checkInDate: new Date("2026-04-23"),
      isNightShift: false,
      isHoliday: false,
      isWeekOff: false,
      rules: DEFAULT_OT_RULES,
    };
    expect(computeOvertime(input).rawOtMinutes).toBe(0);
    expect(computeOvertime({ ...input, workedMinutes: netPunchMinutes(540, 420, 60) }).rawOtMinutes).toBe(60);
    expect(computeOvertime({ ...input, isHoliday: true }).rawOtMinutes).toBe(420);
    expect(computeOvertime({ ...input, isWeekOff: true }).otType).toBe("WEEK_OFF");
  });
  it("distinguishes Saturday in five and six day calendars", () => {
    const saturday = new Date("2026-12-12");
    expect(isPayrollWorkingDay(saturday, 0, 5, false)).toBe(false);
    expect(isPayrollWorkingDay(saturday, 0, 6, false)).toBe(true);
  });
  it("uses the previous occurrence only inside the overnight window", () => {
    const shift = { startTime: "23:00", endTime: "07:00" };
    expect(inOvernightTail(shift, 15)).toBe(true);
    expect(inOvernightTail(shift, 420)).toBe(false);
    expect(inOvernightTail(shift, 1380)).toBe(false);
  });
});

import { payrollJournal, payrollPayments } from "../src/lib/tally-payroll";

describe("salary journals", () => {
  const slip = {
    id: "slip1",
    code: "A&B",
    gross: 1000,
    net: 850,
    components: {
      lines: [
        { type: "EARNING", code: "BASIC", amount: 1000 },
        { type: "DEDUCTION", code: "LOP", amount: 50 },
        { type: "DEDUCTION", code: "PF", amount: 100 },
      ],
    },
  };
  const input = { month: "2024-02", id: "run", slips: [slip], version: "prime2.1" as const };
  it("balances in paise, escapes ledger names and generates stable voucher IDs", () => {
    const result = payrollJournal(input);
    expect(result.total).toBe(950);
    expect(result.journals).toContain("<DATE>20240229</DATE>");
    expect(result.journals).toContain("<AMOUNT>-950.00</AMOUNT>");
    expect(result.masters).toContain("A&amp;B");
    expect(result.journals).toContain('REMOTEID="HRMS-run-slip1"');
    expect(payrollJournal(input)).toEqual(result);
  });
  it("moves salary vouchers onto an Educational-mode day in the same month", () => {
    // February 2024 ends on the 29th, which TallyPrime EDU refuses: use the 2nd.
    expect(payrollJournal({ ...input, educationMode: true }).journals).toContain("<DATE>20240202</DATE>");
    const pay = payrollPayments({ ...input, educationMode: true, bank: "Bank", date: new Date("2024-03-05"), reference: "R" });
    expect(pay.xml).toContain("<DATE>20240302</DATE>");
  });
  it("rejects unbalanced slips", () => {
    expect(() => payrollJournal({ ...input, slips: [{ ...slip, net: 850.01 }] })).toThrow(/Unbalanced/);
  });
  it("exports only recorded net salary payments with a stable bank reference", () => {
    const payments = payrollPayments({ ...input, bank: "A & B Bank", date: new Date("2024-03-05"), reference: "NEFT/9" });
    expect(payments.total).toBe(850);
    expect(payments.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE>')).toBe(true);
    expect(payments.xml).toContain("VCHTYPE=\"Payment\"");
    expect(payments.xml).toContain("<DATE>20240305</DATE>");
    expect(payments.xml).toContain("<REFERENCE>NEFT/9</REFERENCE>");
    expect(payments.xml).toContain("<AMOUNT>-850.00</AMOUNT>");
    expect(payments.xml).toContain("A &amp; B Bank");
    expect(payments.xml).toContain('REMOTEID="HRMS-PAY-run-slip1"');
    expect(payrollPayments({ ...input, bank: "A & B Bank", date: new Date("2024-03-05"), reference: "NEFT/9" })).toEqual(payments);
    expect(() => payrollPayments({ ...input, bank: "SALARY PAYABLE - A&B", date: new Date("2024-03-05"), reference: "X" })).toThrow();
  });
});
