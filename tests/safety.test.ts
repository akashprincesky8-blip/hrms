import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import {
  ACTION_FROM, INCIDENT_ACTIONS, availableActions, closeError, incidentFieldError, incidentPrefix, isActionOverdue, isLostTimeInjury, ltifr,
  managesIncident, nextIncidentNo, nextStatus, patchSchema, periodWhere, reportSchema, summarize, type IncidentFields, type SummaryRow,
} from "../src/lib/safety";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe("transitions", () => {
  it("moves through open, investigating and closed", () => {
    expect(nextStatus("investigate", "OPEN")).toBe("INVESTIGATING");
    expect(nextStatus("investigate", "INVESTIGATING")).toBe("INVESTIGATING");
    expect(nextStatus("update", "OPEN")).toBe("OPEN");
    expect(nextStatus("update", "INVESTIGATING")).toBe("INVESTIGATING");
    expect(nextStatus("close", "OPEN")).toBe("CLOSED");
    expect(nextStatus("close", "INVESTIGATING")).toBe("CLOSED");
    expect(nextStatus("reopen", "CLOSED")).toBe("INVESTIGATING");
    expect(nextStatus("mark-reported", "CLOSED")).toBe("CLOSED");
    expect(nextStatus("mark-reported", "OPEN")).toBe("OPEN");
  });

  it("refuses steps that do not apply, with 409", () => {
    for (const [action, current] of [["close", "CLOSED"], ["update", "CLOSED"], ["investigate", "CLOSED"], ["reopen", "OPEN"], ["reopen", "INVESTIGATING"]] as const) {
      expect(() => nextStatus(action, current)).toThrow(expect.objectContaining({ status: 409 }));
    }
    expect(() => nextStatus("update", "CLOSED")).toThrow(/reopen it first/);
    expect(() => nextStatus("close", "WEIRD")).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("offers only the actions a status allows; authority report only when reportable", () => {
    expect(availableActions("OPEN", false)).toEqual(["investigate", "update", "close"]);
    expect(availableActions("OPEN", true)).toEqual(["investigate", "update", "close", "mark-reported"]);
    expect(availableActions("CLOSED", false)).toEqual(["reopen"]);
    expect(availableActions("CLOSED", true)).toEqual(["reopen", "mark-reported"]);
    expect(INCIDENT_ACTIONS.every((a) => ACTION_FROM[a].length > 0)).toBe(true);
  });
});

describe("field rules", () => {
  const base: IncidentFields = {
    type: "INJURY", occurredAt: new Date("2026-12-01T08:00:00Z"), reportedAt: new Date("2026-12-01T09:00:00Z"),
    injuredEmployeeId: "e1", injuryNature: "Cut", bodyPart: "Hand", lostDays: 2, actionDueOn: d("2026-12-10"), authorityReportedOn: null,
  };
  const now = new Date("2026-12-05T00:00:00Z");

  it("accepts a consistent injury", () => {
    expect(incidentFieldError(base, now)).toBeNull();
  });
  it("keeps injury details to injury incidents", () => {
    expect(incidentFieldError({ ...base, type: "NEAR_MISS" }, now)).toMatch(/Only injury/);
    expect(incidentFieldError({ ...base, type: "HAZARD", injuredEmployeeId: null, injuryNature: null, bodyPart: null, lostDays: 0 }, now)).toBeNull();
  });
  it("rejects negative or fractional lost days", () => {
    expect(incidentFieldError({ ...base, lostDays: -1 }, now)).toMatch(/Lost days/);
    expect(incidentFieldError({ ...base, lostDays: 1.5 }, now)).toMatch(/Lost days/);
  });
  it("checks dates against the incident", () => {
    expect(incidentFieldError({ ...base, occurredAt: new Date("2026-12-06T00:00:00Z"), reportedAt: new Date("2026-12-07T00:00:00Z") }, now)).toMatch(/future/);
    expect(incidentFieldError({ ...base, occurredAt: new Date("2026-12-01T12:00:00Z") }, now)).toMatch(/after it was reported/);
    expect(incidentFieldError({ ...base, actionDueOn: d("2026-11-30") }, now)).toMatch(/due date/);
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-11-30") }, now)).toMatch(/before the incident/);
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-20") }, now)).toMatch(/future/);
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-03") }, now)).toBeNull();
  });
  it("refuses an authority report dated tomorrow in the company time zone (audit B15)", () => {
    // 26 Dec 12:00 IST: 27 Dec is tomorrow (the old 36-hour allowance let it through).
    const noonIst = new Date("2026-12-26T06:30:00Z");
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-27") }, noonIst, "Asia/Kolkata")).toMatch(/future/);
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-26") }, noonIst, "Asia/Kolkata")).toBeNull();
    // 27 Dec 00:30 IST is still 26 Dec in UTC: the company's own day decides.
    const afterMidnightIst = new Date("2026-12-26T19:00:00Z");
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-27") }, afterMidnightIst, "Asia/Kolkata")).toBeNull();
    expect(incidentFieldError({ ...base, authorityReportedOn: d("2026-12-27") }, afterMidnightIst, "UTC")).toMatch(/future/);
  });
  it("closing needs root cause and corrective action", () => {
    expect(closeError({ rootCause: null, correctiveAction: "Guard fitted" })).toMatch(/root cause/);
    expect(closeError({ rootCause: "No guard", correctiveAction: "  " })).toMatch(/corrective action/);
    expect(closeError({ rootCause: "No guard", correctiveAction: "Guard fitted" })).toBeNull();
  });
  it("flags overdue actions only on open incidents", () => {
    expect(isActionOverdue({ status: "INVESTIGATING", actionDueOn: d("2026-12-01") }, d("2026-12-02"))).toBe(true);
    expect(isActionOverdue({ status: "INVESTIGATING", actionDueOn: d("2026-12-02") }, d("2026-12-02"))).toBe(false);
    expect(isActionOverdue({ status: "CLOSED", actionDueOn: d("2026-12-01") }, d("2026-12-02"))).toBe(false);
    expect(isActionOverdue({ status: "OPEN", actionDueOn: null }, d("2026-12-02"))).toBe(false);
  });
});

describe("schemas", () => {
  it("validates a report", () => {
    expect(reportSchema.safeParse({ type: "NEAR_MISS", description: "Oil on floor" }).success).toBe(true);
    expect(reportSchema.safeParse({ type: "FIRE", description: "x" }).success).toBe(false);
    expect(reportSchema.safeParse({ type: "INJURY", description: "x", lostDays: -2 }).success).toBe(false);
    expect(reportSchema.safeParse({ type: "INJURY", description: "  " }).success).toBe(false);
    const parsed = reportSchema.parse({ type: "INJURY", description: "x", area: "", occurredAt: "2026-12-01T08:00:00.000Z" });
    expect([parsed.severity, parsed.area, parsed.occurredAt?.toISOString()]).toEqual(["LOW", null, "2026-12-01T08:00:00.000Z"]);
  });
  it("validates each PATCH action", () => {
    expect(patchSchema.safeParse({ action: "investigate", rootCause: "Worn belt", actionDueOn: "2026-12-31" }).success).toBe(true);
    expect(patchSchema.safeParse({ action: "investigate", actionDueOn: "31-12-2026" }).success).toBe(false);
    expect(patchSchema.safeParse({ action: "reopen" }).success).toBe(false);
    expect(patchSchema.safeParse({ action: "reopen", reason: "New evidence" }).success).toBe(true);
    expect(patchSchema.safeParse({ action: "mark-reported", authorityReportedOn: "2026-12-02" }).success).toBe(false);
    expect(patchSchema.safeParse({ action: "mark-reported", authorityReportedOn: "2026-12-02", authorityRef: "IF/123" }).success).toBe(true);
    expect(patchSchema.safeParse({ action: "update", lostDays: -1 }).success).toBe(false);
    expect(patchSchema.safeParse({ action: "delete" }).success).toBe(false);
  });
});

describe("numbering", () => {
  it("continues after the highest number of the year", () => {
    const prefix = incidentPrefix(2026);
    expect(prefix).toBe("INC/2026/");
    expect(nextIncidentNo(prefix, [])).toBe("INC/2026/0001");
    expect(nextIncidentNo(prefix, ["INC/2026/0001", "INC/2026/0007", null, "INC/2025/0099"])).toBe("INC/2026/0008");
    expect(nextIncidentNo(prefix, ["INC/2026/9999"])).toBe("INC/2026/10000");
    expect(nextIncidentNo(prefix, ["INC/2026/10000", "INC/2026/9999"])).toBe("INC/2026/10001");
  });
});

describe("summary", () => {
  const row = (over: Partial<SummaryRow>): SummaryRow => ({ type: "NEAR_MISS", severity: "LOW", status: "OPEN", lostDays: null, reportable: false, authorityReportedOn: null, ...over });

  it("counts by type, severity and status, with lost days", () => {
    const s = summarize([
      row({}), row({ type: "INJURY", severity: "HIGH", lostDays: 3, status: "CLOSED" }), row({ type: "INJURY", lostDays: 0 }),
      row({ type: "HAZARD", severity: "CRITICAL", reportable: true }), row({ type: "PROPERTY_DAMAGE", reportable: true, authorityReportedOn: d("2026-12-01"), status: "INVESTIGATING" }),
    ]);
    expect(s.total).toBe(5);
    expect(s.byType).toEqual({ NEAR_MISS: 1, INJURY: 2, PROPERTY_DAMAGE: 1, HAZARD: 1 });
    expect(s.bySeverity).toEqual({ LOW: 3, MEDIUM: 0, HIGH: 1, CRITICAL: 1 });
    expect(s.byStatus).toEqual({ OPEN: 3, INVESTIGATING: 1, CLOSED: 1 });
    expect([s.lostDays, s.lostTimeInjuries, s.reportablePending]).toEqual([3, 1, 1]);
    expect([s.ltifr, s.manHours]).toEqual([null, null]);
  });

  it("computes LTIFR only from supplied man-hours", () => {
    expect(ltifr(2, 400_000)).toBe(5);
    expect(ltifr(1, 300_000)).toBe(3.33);
    expect(ltifr(0, 100_000)).toBe(0);
    expect(ltifr(2, null)).toBeNull();
    expect(ltifr(2, 0)).toBeNull();
    expect(ltifr(2, -5)).toBeNull();
    expect(summarize([row({ type: "INJURY", lostDays: 1 })], 1_000_000).ltifr).toBe(1);
    expect(isLostTimeInjury({ type: "NEAR_MISS", lostDays: 5 })).toBe(false);
  });

  it("filters the period on the day it happened, else the day reported", () => {
    expect(periodWhere(null, null)).toEqual({});
    const where = periodWhere(d("2026-12-01"), d("2026-12-31"));
    const range = { gte: d("2026-12-01"), lt: d("2027-01-01") };
    expect(where).toEqual({ OR: [{ occurredAt: range }, { occurredAt: null, reportedAt: range }] });
  });
});

describe("manage coverage", () => {
  it("follows the manage scope's plants", () => {
    expect(managesIncident({ manageScope: "NONE", managePlants: null }, "L1")).toBe(false);
    expect(managesIncident({ manageScope: "COMPANY", managePlants: null }, null)).toBe(true);
    expect(managesIncident({ manageScope: "COMPANY", managePlants: ["L1"] }, "L1")).toBe(true);
    expect(managesIncident({ manageScope: "COMPANY", managePlants: ["L1"] }, "L2")).toBe(false);
    expect(managesIncident({ manageScope: "PLANT", managePlants: ["L1"] }, null)).toBe(false);
  });
});
