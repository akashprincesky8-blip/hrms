import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Scoping and report-row coverage.
 *
 * `teamScope` is the manager data boundary (who may see whose rows),
 * `buildReportRows` feeds the Reports page and the AI insights, and the
 * geo-fence helpers decide whether a punch lands. All are pure or mockable,
 * so they are pinned here without a database.
 */

const mocks = vi.hoisted(() => ({
  employeeFindMany: vi.fn(),
  employeeFindFirst: vi.fn(),
  attendanceFindMany: vi.fn(),
  holidayFindMany: vi.fn(),
  companyFindUnique: vi.fn(),
  overtimeFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    employee: { findMany: mocks.employeeFindMany, findFirst: mocks.employeeFindFirst },
    attendanceRecord: { findMany: mocks.attendanceFindMany },
    holiday: { findMany: mocks.holidayFindMany },
    overtimeLog: { findMany: mocks.overtimeFindMany },
    company: { findUnique: mocks.companyFindUnique },
  },
}));

import { teamScope } from "../src/lib/workforce";
import { buildReportRows } from "../src/lib/reports";
import { checkAssignedSite, checkPunchGeoFence, distanceMeters } from "../src/lib/attendance";
import { signAssistantMessage, verifyAssistantMessage } from "../src/lib/ai-history";

const emptySettings = {
  timezone: "Asia/Kolkata",
  country: "IN",
  settings: null as null | Record<string, unknown>,
};

describe("teamScope", () => {
  it("does not narrow non-manager roles (tenant scoping happens elsewhere)", () => {
    expect(teamScope({ role: "ADMIN", employeeId: "a1" })).toEqual({});
    expect(teamScope({ role: "HR" })).toEqual({});
    expect(teamScope({ role: "EMPLOYEE", employeeId: "e1" })).toEqual({});
  });

  it("gives a manager only themself and their direct reports", () => {
    expect(teamScope({ role: "MANAGER", employeeId: "m1" })).toEqual({
      OR: [{ id: "m1" }, { managerId: "m1" }],
    });
  });

  it("gives an unlinked manager an empty set, not the whole company", () => {
    expect(teamScope({ role: "MANAGER" })).toEqual({ id: { in: [] } });
    expect(teamScope({ role: "MANAGER", employeeId: null })).toEqual({ id: { in: [] } });
  });
});

describe("buildReportRows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.companyFindUnique.mockResolvedValue(emptySettings);
    mocks.holidayFindMany.mockResolvedValue([]);
    mocks.overtimeFindMany.mockResolvedValue([]);
    mocks.attendanceFindMany.mockResolvedValue([]);
    mocks.employeeFindMany.mockResolvedValue([
      {
        id: "e1",
        employeeCode: "E1",
        firstName: "Ada",
        lastName: "Lovelace",
        dateOfJoining: new Date("2020-01-01"),
        dateOfLeaving: null,
        shiftAssignments: [],
        department: null,
        defaultShift: null,
      },
    ]);
  });

  it("counts every past working day without a record as absent", async () => {
    // January 2025 is fully in the past: cutoff = 31 Jan, and with the
    // default Sunday week-off that is 31 - 4 Sundays (5/12/19/26) = 27 days.
    const rows = await buildReportRows("c", "2025-01", "attendance", {});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ employeeCode: "E1", present: 0, absent: 27, onLeave: 0, lateMarks: 0, otHours: 0 });
  });

  it("applies the caller's scope to the employee query", async () => {
    await buildReportRows("c", "2025-01", "attendance", { id: { in: ["e1"] } });
    expect(mocks.employeeFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ AND: { id: { in: ["e1"] } } }) }),
    );
  });

  it("aggregates overtime from the logs for the overtime report", async () => {
    mocks.overtimeFindMany.mockResolvedValue([
      { employeeId: "e1", otType: "WEEKDAY", actualMinutes: 120, status: "APPROVED" },
      { employeeId: "e1", otType: "WEEK_OFF", actualMinutes: 60, status: "REJECTED" },
    ]);
    const [row] = await buildReportRows("c", "2025-01", "overtime", {});
    // Default OT rules do not require pre-approval, so AUTO_DRAFT/APPROVED/PAID
    // count as payable and REJECTED never does.
    expect(row).toMatchObject({ totalOtMinutes: 0, approvedOtMinutes: 120, byType: { WEEKDAY: 120, WEEK_OFF: 60 } });
  });
});

describe("geo-fence helpers", () => {
  it("measures haversine metres for a known separation", () => {
    // 0.001° of latitude ≈ 111.19 m anywhere on the globe.
    expect(distanceMeters(19.0, 73.0, 19.001, 73.0)).toBeGreaterThanOrEqual(109);
    expect(distanceMeters(19.0, 73.0, 19.001, 73.0)).toBeLessThanOrEqual(113);
    expect(distanceMeters(19.0, 73.0, 19.0, 73.0)).toBe(0);
  });

  const assignment = {
    site: { id: "s1", name: "Client Site", lat: 19.0, lng: 73.0, radius: 100, active: true, client: { companyId: "c", isActive: true } },
    shift: { companyId: "c" },
  } as unknown as NonNullable<Awaited<ReturnType<typeof import("../src/lib/attendance").assignedSite>>>;

  it("accepts an accurate punch inside the assigned site radius", () => {
    const result = checkAssignedSite(assignment, "c", { lat: 19.0005, lng: 73.0, accuracy: 20 });
    expect(result.allowed).toBe(true);
    expect(result.distance).toBeLessThanOrEqual(100);
  });

  it("denies punches outside the radius or without an accurate fix", () => {
    expect(checkAssignedSite(assignment, "c", { lat: 19.01, lng: 73.0, accuracy: 20 }).allowed).toBe(false);
    expect(checkAssignedSite(assignment, "c", { lat: 19.0, lng: 73.0 }).allowed).toBe(false);
    expect(checkAssignedSite(assignment, "c", { lat: 19.0, lng: 73.0, accuracy: 0 }).allowed).toBe(false);
    // Accuracy worse than the whole radius cannot prove presence inside it.
    expect(checkAssignedSite(assignment, "c", { lat: 19.0, lng: 73.0, accuracy: 150 }).allowed).toBe(false);
  });

  it("denies a stale assignment from another company", () => {
    const foreign = {
      ...assignment,
      site: { ...assignment.site, client: { companyId: "other", isActive: true } },
    } as unknown as typeof assignment;
    expect(checkAssignedSite(foreign, "c", { lat: 19.0, lng: 73.0, accuracy: 20 }).allowed).toBe(false);
  });

  it("enforces and relaxes the company geo-fence by policy flag", async () => {
    mocks.employeeFindFirst.mockResolvedValue({
      location: { companyId: "c", name: "Plant", geoLat: 19.0, geoLng: 73.0, geoFenceRadiusM: 50 },
    });
    const inside = await checkPunchGeoFence("c", "e1", 19.0001, 73.0, true, 10);
    expect(inside.allowed).toBe(true);
    const outside = await checkPunchGeoFence("c", "e1", 19.01, 73.0, true, 10);
    expect(outside.allowed).toBe(false);
    expect(outside.error).toMatch(/outside the geo-fence/i);
    // Same punch when enforcement is off is only flagged, never blocking.
    expect((await checkPunchGeoFence("c", "e1", 19.01, 73.0, false, 10)).allowed).toBe(true);
    // Enforcement with no site or no coordinates refuses instead of defaulting open.
    mocks.employeeFindFirst.mockResolvedValue(null);
    expect((await checkPunchGeoFence("c", "e1", 19.0, 73.0, true, 10)).allowed).toBe(false);
    mocks.employeeFindFirst.mockResolvedValue({
      location: { companyId: "c", name: "Plant", geoLat: 19.0, geoLng: 73.0, geoFenceRadiusM: 50 },
    });
    expect((await checkPunchGeoFence("c", "e1", undefined, undefined, true)).allowed).toBe(false);
  });
});

describe("AI history signatures", () => {
  it("verifies its own signature and rejects tampering", () => {
    const content = "You were present 21 days this month.";
    const sig = signAssistantMessage(content);
    expect(verifyAssistantMessage(content, sig)).toBe(true);
    expect(verifyAssistantMessage(`${content} (forged)`, sig)).toBe(false);
    expect(verifyAssistantMessage(content, `${sig.slice(0, -1)}x`)).toBe(false);
    expect(verifyAssistantMessage(content, undefined)).toBe(false);
    expect(verifyAssistantMessage(content, "")).toBe(false);
  });

  it("cannot be replayed as another proof type", () => {
    // The HMAC is domain-separated: a signature over the same bytes under a
    // different label must not verify.
    const content = "same-bytes";
    const sig = signAssistantMessage(content);
    expect(verifyAssistantMessage(`nypun-ai-assistant:v1:${content}`, sig)).toBe(false);
    expect(sig).not.toBe(signAssistantMessage("other"));
  });
});
