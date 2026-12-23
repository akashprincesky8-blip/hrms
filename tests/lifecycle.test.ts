import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { daysBetween, expectedLastDay, fullNoticeEnd, isLifecycle, lifecycleStatus, lifecycleWhere, noticeShortfallDays, pickSeparation } from "../src/lib/lifecycle";
import type { SeparationStage, SeparationType } from "@prisma/client";

const d = (value: string) => new Date(`${value}T00:00:00.000Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);
const sep = (type: SeparationType, stage: SeparationStage, extra: { actualLastDay?: Date; createdAt?: Date } = {}) => ({ type, stage, ...extra });

describe("lifecycleStatus", () => {
  it("is Live for current staff without an open separation, whatever the status", () => {
    for (const status of ["ACTIVE", "ON_LEAVE", "SUSPENDED"] as const) expect(lifecycleStatus({ status }, null)).toBe("Live");
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("RESIGNATION", "WITHDRAWN"))).toBe("Live");
    // Rehired after an earlier relieved separation.
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("TERMINATION", "RELIEVED"))).toBe("Live");
  });

  it("maps open separations: Resigned, Notice, Absconding; HR cases awaiting approval stay Live", () => {
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("RESIGNATION", "REQUESTED"))).toBe("Resigned");
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("RESIGNATION", "NOTICE"))).toBe("Notice");
    expect(lifecycleStatus({ status: "ON_LEAVE" }, sep("TERMINATION", "NOTICE"))).toBe("Notice");
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("TERMINATION", "REQUESTED"))).toBe("Live");
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("RETIREMENT", "REQUESTED"))).toBe("Live");
    expect(lifecycleStatus({ status: "ACTIVE" }, sep("ABSCONDING", "REQUESTED"))).toBe("Absconding");
    expect(lifecycleStatus({ status: "SUSPENDED" }, sep("ABSCONDING", "NOTICE"))).toBe("Absconding");
  });

  it("maps exits by separation type and a direct exit to Left", () => {
    const exited = { status: "EXITED" as const };
    expect(lifecycleStatus(exited, null)).toBe("Left");
    expect(lifecycleStatus(exited, sep("RESIGNATION", "RELIEVED"))).toBe("Relieved");
    expect(lifecycleStatus(exited, sep("END_OF_CONTRACT", "CLOSED"))).toBe("Relieved");
    expect(lifecycleStatus(exited, sep("MUTUAL", "RELIEVED"))).toBe("Relieved");
    expect(lifecycleStatus(exited, sep("TERMINATION", "CLOSED"))).toBe("Terminated");
    expect(lifecycleStatus(exited, sep("ABSCONDING", "RELIEVED"))).toBe("Terminated");
    expect(lifecycleStatus(exited, sep("RETIREMENT", "RELIEVED"))).toBe("Retired");
    expect(lifecycleStatus(exited, sep("DEATH", "RELIEVED"))).toBe("Left");
    expect(lifecycleStatus(exited, sep("RESIGNATION", "WITHDRAWN"))).toBe("Left");
  });

  it("picks the open separation first, else the latest relieved one", () => {
    const old = sep("TERMINATION", "CLOSED", { actualLastDay: d("2022-01-31") });
    const recent = sep("RETIREMENT", "RELIEVED", { actualLastDay: d("2025-03-31") });
    const open = sep("RESIGNATION", "NOTICE");
    expect(pickSeparation([old, recent])).toBe(recent);
    expect(pickSeparation([old, recent, open])).toBe(open);
    expect(pickSeparation([sep("RESIGNATION", "WITHDRAWN")])).toBeNull();
    expect(pickSeparation([])).toBeNull();
  });

  it("validates lifecycle names and builds a filter for each", () => {
    expect(isLifecycle("Notice")).toBe(true);
    expect(isLifecycle("notice")).toBe(false);
    expect(lifecycleWhere("Terminated")).toMatchObject({ status: "EXITED", separations: { some: { type: { in: ["TERMINATION", "ABSCONDING"] } } } });
    expect(lifecycleWhere("Live")).toMatchObject({ status: { not: "EXITED" } });
  });
});

describe("notice date maths", () => {
  it("counts the start day: 30 days from 1 Jan ends 30 Jan", () => {
    expect(iso(fullNoticeEnd(d("2026-01-01"), 30))).toBe("2026-01-30");
    expect(iso(expectedLastDay(d("2026-01-01"), 30))).toBe("2026-01-30");
    expect(iso(expectedLastDay(d("2026-01-01"), 30, 10))).toBe("2026-01-20");
    expect(iso(expectedLastDay(d("2026-02-20"), 15))).toBe("2026-03-06"); // across a short February
    expect(iso(expectedLastDay(d("2028-02-20"), 15))).toBe("2028-03-05"); // leap year
  });

  it("never ends before the start: no notice or a full waiver ends on the start day", () => {
    expect(iso(expectedLastDay(d("2026-05-10"), 0))).toBe("2026-05-10");
    expect(iso(expectedLastDay(d("2026-05-10"), 30, 30))).toBe("2026-05-10");
    expect(iso(expectedLastDay(d("2026-05-10"), 30, 99))).toBe("2026-05-10"); // waiver clamped
  });

  it("computes the shortfall once, net of the waiver", () => {
    const base = { noticeStart: d("2026-01-01"), noticeDays: 30 };
    expect(noticeShortfallDays({ ...base, actualLastDay: d("2026-01-30") })).toBe(0);
    expect(noticeShortfallDays({ ...base, actualLastDay: d("2026-02-15") })).toBe(0); // served more
    expect(noticeShortfallDays({ ...base, actualLastDay: d("2026-01-20") })).toBe(10);
    expect(noticeShortfallDays({ ...base, waived: 4, actualLastDay: d("2026-01-20") })).toBe(6);
    expect(noticeShortfallDays({ ...base, waived: 10, actualLastDay: d("2026-01-20") })).toBe(0);
    expect(noticeShortfallDays({ ...base, waived: 30, actualLastDay: d("2026-01-01") })).toBe(0);
    // Absconding: notice runs from absentSince, last day the day before = whole notice short.
    expect(noticeShortfallDays({ noticeStart: d("2026-03-10"), noticeDays: 30, actualLastDay: d("2026-03-09") })).toBe(30);
    expect(noticeShortfallDays({ noticeStart: null, noticeDays: 30, actualLastDay: d("2026-03-09") })).toBe(0);
    expect(noticeShortfallDays({ ...base, actualLastDay: null })).toBe(0);
  });

  it("counts whole calendar days", () => {
    expect(daysBetween(d("2026-01-01"), d("2026-01-31"))).toBe(30);
    expect(daysBetween(d("2026-03-31"), d("2026-03-01"))).toBe(-30);
  });
});
