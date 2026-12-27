import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import {
  deskCovers, idLast4, netWeight, normalisePhone, normaliseVehicleNo, passNotOpenMessage, seesContact, vehicleValidTo, vehicleWindowOpen, visitorWindowOpen,
} from "../src/lib/gate";
import {
  addMonths, challanDueDate, challanGaps, daysUntil, headcountFindings, licenceInForce, licenceStatus, overdueMonths,
} from "../src/lib/contractor-compliance";

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("gate helpers", () => {
  it("normalises phone numbers so one visitor is found however the number is typed", () => {
    expect(normalisePhone("98765 43210")).toBe("9876543210");
    expect(normalisePhone("+91 98765-43210")).toBe("9876543210");
    expect(normalisePhone("09876543210")).toBe("9876543210");
    expect(normalisePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalisePhone("12345")).toBeNull();
    expect(normalisePhone("1234567890123456")).toBeNull();
    // Letters are a typo, never silently dropped (audit B14: "98765abcd12" was stored as 9876512).
    expect(normalisePhone("98765abcd12")).toBeNull();
    expect(normalisePhone("98765 43210 ext")).toBeNull();
    expect(normalisePhone("(020) 2612-3456")).toBe("2026123456");
    expect(normalisePhone("98765.43210")).toBe("9876543210");
  });

  it("says plainly why a closed or used pass cannot be checked in (audit B25)", () => {
    expect(passNotOpenMessage("CHECKED_OUT", "visitor")).toBe("This pass is closed: the visitor has left");
    expect(passNotOpenMessage("CHECKED_OUT", "vehicle")).toBe("This pass is closed: the vehicle has left");
    expect(passNotOpenMessage("CHECKED_IN", "visitor")).toMatch(/already checked in/);
    expect(passNotOpenMessage("PENDING", "visitor")).toBe("This pass is still waiting for approval");
    expect(passNotOpenMessage("CANCELLED", "vehicle")).toBe("This pass is cancelled");
  });

  it("keeps only the last 4 characters of an ID number", () => {
    expect(idLast4("1234 5678 9012")).toBe("9012");
    expect(idLast4("abcde1234f")).toBe("234F");
    expect(idLast4("12")).toBeNull();
    expect(idLast4(undefined)).toBeNull();
  });

  it("normalises vehicle numbers to upper case without separators", () => {
    expect(normaliseVehicleNo("mh 12-ab 1234")).toBe("MH12AB1234");
    expect(normaliseVehicleNo("--")).toBeNull();
  });

  it("net weight is the absolute difference, only with both weights", () => {
    expect(netWeight(15000, 5000)).toBe(10000);
    expect(netWeight("4000.25", 12000)).toBe(7999.75);
    expect(netWeight(15000, null)).toBeNull();
  });

  it("visitor window opens 60 minutes early and closes at validTo; vehicles 6 h early to 24 h late", () => {
    const expectedAt = new Date("2026-12-24T10:00:00Z");
    const pass = { expectedAt, validTo: new Date("2026-12-24T18:00:00Z") };
    expect(visitorWindowOpen(pass, new Date("2026-12-24T08:59:00Z"))).toBe(false);
    expect(visitorWindowOpen(pass, new Date("2026-12-24T09:00:00Z"))).toBe(true);
    expect(visitorWindowOpen(pass, new Date("2026-12-24T18:00:01Z"))).toBe(false);
    expect(vehicleValidTo(expectedAt).toISOString()).toBe("2026-12-25T10:00:00.000Z");
    expect(vehicleWindowOpen({ expectedAt }, new Date("2026-12-24T03:59:00Z"))).toBe(false);
    expect(vehicleWindowOpen({ expectedAt }, new Date("2026-12-25T09:00:00Z"))).toBe(true);
    expect(vehicleWindowOpen({ expectedAt }, new Date("2026-12-25T10:01:00Z"))).toBe(false);
  });

  it("contact numbers reach the plant's desk, the host or creator and ADMIN/HR only", () => {
    const pass = { locationId: "a", createdById: "u-creator", hostEmployeeId: "e-host" };
    const employee = { sub: "u-x", companyId: "c", role: "EMPLOYEE", employeeId: "e-x" };
    expect(seesContact(employee, null, pass)).toBe(false);
    expect(seesContact({ ...employee, employeeId: "e-host" }, null, pass)).toBe(true);
    expect(seesContact({ ...employee, sub: "u-creator" }, null, pass)).toBe(true);
    expect(seesContact({ ...employee, role: "MANAGER" }, null, pass)).toBe(false);
    expect(seesContact({ ...employee, role: "HR" }, null, pass)).toBe(true);
    expect(seesContact(employee, { plants: ["b"] }, pass)).toBe(false);
    expect(seesContact(employee, { plants: ["a"] }, pass)).toBe(true);
    expect(deskCovers({ plants: null }, "anything")).toBe(true);
    expect(deskCovers(null, "a")).toBe(false);
  });
});

describe("contractor compliance helpers", () => {
  const today = d("2026-12-24");

  it("licence status: valid through validTo, expiring within the window, no expiry without a date", () => {
    expect(licenceStatus(d("2026-12-23"), today)).toBe("EXPIRED");
    expect(licenceStatus(d("2026-12-24"), today)).toBe("EXPIRING");
    expect(licenceStatus(d("2027-01-23"), today)).toBe("EXPIRING");
    expect(licenceStatus(d("2027-01-24"), today)).toBe("VALID");
    expect(licenceStatus(d("2027-01-24"), today, 60)).toBe("EXPIRING");
    expect(licenceStatus(null, today)).toBe("NO_EXPIRY");
    expect(daysUntil(d("2026-12-31"), today)).toBe(7);
    expect(licenceInForce({ issuedOn: d("2026-12-25"), validTo: null }, today)).toBe(false);
    expect(licenceInForce({ issuedOn: null, validTo: d("2026-12-24") }, today)).toBe(true);
  });

  it("months whose PF/ESI challans are overdue (due the 15th of the next month)", () => {
    expect(addMonths("2026-01", -2)).toBe("2025-11");
    expect(challanDueDate("2026-11").toISOString().slice(0, 10)).toBe("2026-12-15");
    expect(overdueMonths(today, 3)).toEqual(["2026-11", "2026-10", "2026-09"]);
    expect(overdueMonths(d("2026-12-15"), 2)).toEqual(["2026-10"]);
  });

  it("headcount: breach over the plant or company-wide CLRA limit; unlicensed plants above the threshold", () => {
    const workers = [...Array(3).fill({ locationId: "a" }), ...Array(21).fill({ locationId: "b" })];
    const plantLicence = { id: "l1", kind: "CLRA_LICENCE", number: "L1", locationId: "a", issuedOn: null, validTo: d("2027-06-30"), maxWorkers: 2 };
    const found = headcountFindings(workers, [plantLicence], today);
    expect(found.total).toBe(24);
    expect(found.breaches).toEqual([{ licenceId: "l1", number: "L1", locationId: "a", maxWorkers: 2, count: 3 }]);
    expect(found.unlicensed).toEqual([{ locationId: "b", count: 21 }]);

    const companyWide = { ...plantLicence, id: "l2", locationId: null, maxWorkers: 30 };
    expect(headcountFindings(workers, [companyWide], today)).toMatchObject({ breaches: [], unlicensed: [] });
    const expired = { ...companyWide, validTo: d("2026-12-01") };
    expect(headcountFindings(workers, [expired], today).unlicensed).toHaveLength(1);
    expect(headcountFindings(workers, [{ ...companyWide, maxWorkers: 20 }], today).breaches[0]).toMatchObject({ count: 24, maxWorkers: 20 });
    // Other kinds never count as a CLRA licence.
    expect(headcountFindings(workers, [{ ...companyWide, kind: "PF_CODE" }], today).unlicensed).toHaveLength(1);
  });

  it("challan gaps: only months with deployed workers; rejected counts as a gap until resubmitted", () => {
    const gaps = challanGaps(["2026-11", "2026-09"], [
      { kind: "PF", month: "2026-11", status: "VERIFIED" },
      { kind: "ESI", month: "2026-11", status: "REJECTED" },
      { kind: "PF", month: "2026-09", status: "SUBMITTED" },
    ], ["2026-11", "2026-10", "2026-09"]);
    expect(gaps).toEqual([{ month: "2026-11", kind: "ESI", state: "REJECTED" }, { month: "2026-09", kind: "ESI", state: "MISSING" }]);
  });
});
