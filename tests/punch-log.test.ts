import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import {
  appDedupeKey,
  ATTENDANCE_LOCKED_MESSAGE,
  describeWriteRefusal,
  deviceHealth,
  findDuplicateOf,
  machineDedupeKey,
  mergePunch,
  NO_CHECK_IN_MESSAGE,
  parseDirectionCell,
  parsePunchCsv,
  parsePunchTimestamp,
  planPunch,
  resolvePunchDirection,
  summarisePunchResults,
} from "../src/lib/punch-log";
import { ApiError } from "../src/lib/errors";
import { PAYROLL_LOCKED_MESSAGE } from "../src/lib/attendance";

const at = (iso: string) => new Date(iso);

describe("dedupe keys", () => {
  it("is stable for the same device, code and instant, so a re-sent batch maps to the same rows", () => {
    const a = machineDedupeKey("dev1", "nyp001", at("2026-12-10T03:32:00.000Z"));
    expect(a).toBe(machineDedupeKey("dev1", " NYP001 ", at("2026-12-10T09:02:00+05:30")));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  it("differs by device, code or millisecond", () => {
    const base = machineDedupeKey("dev1", "A1", at("2026-12-10T03:32:00.000Z"));
    expect(machineDedupeKey("dev2", "A1", at("2026-12-10T03:32:00.000Z"))).not.toBe(base);
    expect(machineDedupeKey("dev1", "A2", at("2026-12-10T03:32:00.000Z"))).not.toBe(base);
    expect(machineDedupeKey("dev1", "A1", at("2026-12-10T03:32:00.001Z"))).not.toBe(base);
  });
  it("keeps app punches apart from machine punches and from each other", () => {
    const t = at("2026-12-10T03:32:00.000Z");
    expect(appDedupeKey("rec1", "IN", t)).not.toBe(appDedupeKey("rec1", "OUT", t));
    expect(appDedupeKey("rec1", "IN", t)).not.toBe(machineDedupeKey("rec1", "IN", t));
  });
});

describe("direction", () => {
  it("a fixed IN or OUT reader wins over what the machine sent", () => {
    expect(resolvePunchDirection("IN", "OUT")).toBe("IN");
    expect(resolvePunchDirection("OUT", "IN")).toBe("OUT");
    expect(resolvePunchDirection("OUT", null)).toBe("OUT");
  });
  it("a BOTH device uses the payload, else UNKNOWN", () => {
    expect(resolvePunchDirection("BOTH", "OUT")).toBe("OUT");
    expect(resolvePunchDirection("BOTH", null)).toBe("UNKNOWN");
    expect(resolvePunchDirection("BOTH")).toBe("UNKNOWN");
  });
  it("parses CSV direction cells", () => {
    expect(parseDirectionCell("in")).toBe("IN");
    expect(parseDirectionCell(" O ")).toBe("OUT");
    expect(parseDirectionCell("")).toBeNull();
    expect(parseDirectionCell("sideways")).toBeUndefined();
  });
});

describe("duplicate window", () => {
  const previous = [{ id: "a", punchedAt: at("2026-12-10T03:30:00Z") }, { id: "b", punchedAt: at("2026-12-10T03:40:00Z") }];
  it("marks a punch within the window as a duplicate of the nearest earlier log", () => {
    expect(findDuplicateOf(previous, at("2026-12-10T03:31:30Z"), 2)).toBe("a");
    expect(findDuplicateOf(previous, at("2026-12-10T03:32:00Z"), 2)).toBe("a");
    expect(findDuplicateOf(previous, at("2026-12-10T03:39:00Z"), 2)).toBe("b");
  });
  it("outside the window, or with the window off, it is a new punch", () => {
    expect(findDuplicateOf(previous, at("2026-12-10T03:32:01Z"), 2)).toBeNull();
    expect(findDuplicateOf(previous, at("2026-12-10T03:30:30Z"), 0)).toBeNull();
    expect(findDuplicateOf([], at("2026-12-10T03:30:30Z"), 5)).toBeNull();
  });
});

describe("timestamps and CSV", () => {
  it("takes ISO with offset as is and rejects it without one when an offset is required", () => {
    expect(parsePunchTimestamp("2026-12-10T09:02:11+05:30", "UTC", true)?.toISOString()).toBe("2026-12-10T03:32:11.000Z");
    expect(parsePunchTimestamp("2026-12-10T03:32:11Z", "UTC", true)?.toISOString()).toBe("2026-12-10T03:32:11.000Z");
    expect(parsePunchTimestamp("2026-12-10T09:02:11", "Asia/Kolkata", true)).toBeNull();
    expect(parsePunchTimestamp("yesterday", "Asia/Kolkata")).toBeNull();
  });
  it("reads local machine times in the company timezone, ISO or day-first", () => {
    expect(parsePunchTimestamp("2026-12-10 09:02:11", "Asia/Kolkata")?.toISOString()).toBe("2026-12-10T03:32:11.000Z");
    expect(parsePunchTimestamp("10/12/2026 09:02", "Asia/Kolkata")?.toISOString()).toBe("2026-12-10T03:32:00.000Z");
    expect(parsePunchTimestamp("10-12-2026 18:30:05", "Asia/Kolkata")?.toISOString()).toBe("2026-12-10T13:00:05.000Z");
    expect(parsePunchTimestamp("2026-02-30 09:00", "Asia/Kolkata")).toBeNull();
  });
  it("parses rows, skips a header and reports bad lines without failing the file", () => {
    const csv = "\uFEFFEmployee Code,Date Time,Direction\r\nnyp1,2026-12-10 09:00,IN\r\n\r\nNYP2,\"2026-12-10 09:05:30\",\r\nNYP3,not a date,IN\r\nNYP4,2026-12-10 18:00,sideways\r\n,2026-12-10 18:00,OUT\r\n";
    const { rows, errors } = parsePunchCsv(csv, "Asia/Kolkata");
    expect(rows).toEqual([
      { line: 2, employeeCode: "NYP1", punchedAt: at("2026-12-10T03:30:00.000Z"), direction: "IN" },
      { line: 4, employeeCode: "NYP2", punchedAt: at("2026-12-10T03:35:30.000Z"), direction: null },
    ]);
    expect(errors.map((e) => e.line)).toEqual([5, 6, 7]);
  });
  it("accepts semicolon-separated exports", () => {
    const { rows, errors } = parsePunchCsv("A1;2026-12-10 09:00;OUT\nA2;2026-12-10 09:01", "UTC");
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.employeeCode, r.direction])).toEqual([["A1", "OUT"], ["A2", null]]);
  });
});

describe("attendance day planning", () => {
  const today = at("2026-12-11T00:00:00Z");
  const yesterday = at("2026-12-10T00:00:00Z");
  const day = { startTime: "09:00", endTime: "18:00" };
  const night = { startTime: "22:00", endTime: "06:00" };
  const base = { today, yesterday, todayRecord: null, yesterdayRecord: null, priorShift: day };

  it("an IN in a night shift's tail belongs to the previous day, otherwise to today", () => {
    expect(planPunch({ ...base, punchedAt: at("2026-12-11T03:30:00Z"), direction: "IN", minuteOfDay: 540 })).toEqual({ date: today, role: "IN" });
    expect(planPunch({ ...base, priorShift: night, punchedAt: at("2026-12-10T23:30:00Z"), direction: "IN", minuteOfDay: 300 })).toEqual({ date: yesterday, role: "IN" });
  });
  it("an OUT closes today's check-in, or last night's within the grace window", () => {
    const checkIn = at("2026-12-11T03:30:00Z");
    expect(planPunch({ ...base, todayRecord: { checkInAt: checkIn }, punchedAt: at("2026-12-11T12:40:00Z"), direction: "OUT", minuteOfDay: 1090 })).toEqual({ date: today, role: "OUT" });
    const nightIn = at("2026-12-10T16:35:00Z"); // 22:05 IST
    expect(planPunch({
      ...base, priorShift: night, yesterdayRecord: { checkInAt: nightIn, checkOutAt: null },
      punchedAt: at("2026-12-11T00:40:00Z"), direction: "OUT", minuteOfDay: 370,
    })).toEqual({ date: yesterday, role: "OUT" });
  });
  it("an OUT with nothing to close is an error, never invented hours", () => {
    expect(planPunch({ ...base, punchedAt: at("2026-12-11T12:40:00Z"), direction: "OUT", minuteOfDay: 1090 })).toEqual({ error: NO_CHECK_IN_MESSAGE });
    // Yesterday's closed day shift is not reopened by a stray morning OUT.
    expect(planPunch({
      ...base, yesterdayRecord: { checkInAt: at("2026-12-10T03:30:00Z"), checkOutAt: at("2026-12-10T12:30:00Z") },
      punchedAt: at("2026-12-11T02:30:00Z"), direction: "OUT", minuteOfDay: 480,
    })).toEqual({ error: NO_CHECK_IN_MESSAGE });
  });
  it("UNKNOWN punches merge into the day (night attribution included)", () => {
    expect(planPunch({ ...base, punchedAt: at("2026-12-11T03:30:00Z"), direction: "UNKNOWN", minuteOfDay: 540 })).toEqual({ date: today, role: "MERGE" });
    expect(planPunch({
      ...base, priorShift: night, yesterdayRecord: { checkInAt: at("2026-12-10T16:35:00Z"), checkOutAt: null },
      punchedAt: at("2026-12-11T00:40:00Z"), direction: "UNKNOWN", minuteOfDay: 370,
    })).toEqual({ date: yesterday, role: "MERGE" });
  });
  it("first IN, last OUT", () => {
    const t = (h: number) => at(`2026-12-11T${String(h).padStart(2, "0")}:00:00Z`);
    const empty = { checkInAt: null, checkOutAt: null };
    expect(mergePunch(empty, t(4), "MERGE")).toEqual({ checkInAt: t(4), checkOutAt: null });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: null }, t(12), "MERGE")).toEqual({ checkInAt: t(4), checkOutAt: t(12) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(12) }, t(13), "MERGE")).toEqual({ checkInAt: t(4), checkOutAt: t(13) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(13) }, t(8), "MERGE")).toEqual({ checkInAt: t(4), checkOutAt: t(13) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: null }, t(3), "MERGE")).toEqual({ checkInAt: t(3), checkOutAt: t(4) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(13) }, t(5), "IN")).toEqual({ checkInAt: t(4), checkOutAt: t(13) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(13) }, t(3), "IN")).toEqual({ checkInAt: t(3), checkOutAt: t(13) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(13) }, t(11), "OUT")).toEqual({ checkInAt: t(4), checkOutAt: t(13) });
    expect(mergePunch({ checkInAt: t(4), checkOutAt: t(13) }, t(14), "OUT")).toEqual({ checkInAt: t(4), checkOutAt: t(14) });
  });
});

describe("refusals, health and summary", () => {
  it("turns database lock exceptions into readable messages", () => {
    expect(describeWriteRefusal(new Error("Invalid `tx.attendanceRecord.update()` invocation: ERROR: HRMS_PAYROLL_PERIOD_LOCKED"))).toBe(PAYROLL_LOCKED_MESSAGE);
    expect(describeWriteRefusal(new Error("db error: ERROR: HRMS_ATTENDANCE_PERIOD_LOCKED"))).toBe(ATTENDANCE_LOCKED_MESSAGE);
    expect(describeWriteRefusal(new ApiError(409, "Approved leave exists for this day"))).toBe("Approved leave exists for this day");
    expect(describeWriteRefusal(new Error("connection reset"))).toBeNull();
  });
  it("is online within two heartbeat intervals of any activity", () => {
    const now = at("2026-12-11T10:00:00Z");
    const device = { isActive: true, heartbeatIntervalMin: 15, lastHeartbeatAt: at("2026-12-11T09:31:00Z"), lastSeenAt: null };
    expect(deviceHealth(device, null, now).status).toBe("online");
    expect(deviceHealth({ ...device, lastHeartbeatAt: at("2026-12-11T09:29:00Z") }, null, now).status).toBe("offline");
    expect(deviceHealth({ ...device, lastHeartbeatAt: at("2026-12-11T09:00:00Z") }, at("2026-12-11T09:50:00Z"), now)).toEqual({ status: "online", lastActivityAt: at("2026-12-11T09:50:00Z") });
    expect(deviceHealth({ ...device, lastHeartbeatAt: null }, null, now).status).toBe("never");
    expect(deviceHealth({ ...device, isActive: false }, null, now).status).toBe("disabled");
  });
  it("counts re-sent rows only as resent", () => {
    expect(summarisePunchResults([
      { status: "PROCESSED", resent: false }, { status: "PROCESSED", resent: true }, { status: "DUPLICATE", resent: false },
      { status: "UNMATCHED", resent: false }, { status: "ERROR", resent: false }, { status: "INVALID", resent: false },
    ])).toEqual({ received: 6, stored: 4, resent: 1, processed: 1, duplicate: 1, unmatched: 1, error: 1, invalid: 1 });
  });
});
