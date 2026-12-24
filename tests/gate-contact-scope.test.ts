import { describe, expect, it, vi } from "vitest";

// Plant access rows for the plant-limited HR user.
const access = vi.hoisted(() => ({ rows: [] as { locationId: string; location: { companyId: string } }[] }));
vi.mock("@/lib/db", () => ({ db: { userPlantAccess: { findMany: async () => access.rows } } }));

import { seesContact, vehiclePassViews, visitorPassViews } from "../src/lib/gate";

const pass = { locationId: "plant-b", createdById: "u-other", hostEmployeeId: "e-other" };

describe("gate contact details respect plant scope (audit M1)", () => {
  it("HR limited to some plants sees contacts only at those plants; ADMIN and unrestricted HR everywhere", () => {
    const hr = { sub: "u-hr", companyId: "c", role: "HR", employeeId: "e-hr" };
    expect(seesContact(hr, null, pass, ["plant-a"])).toBe(false);
    expect(seesContact(hr, null, { ...pass, locationId: "plant-a" }, ["plant-a"])).toBe(true);
    expect(seesContact(hr, null, pass, null)).toBe(true);
    expect(seesContact({ ...hr, role: "ADMIN" }, null, pass, null)).toBe(true);
    // Desk, host and requester rules are unchanged.
    expect(seesContact(hr, { plants: ["plant-b"] }, pass, ["plant-a"])).toBe(true);
    expect(seesContact({ ...hr, sub: "u-other" }, null, pass, ["plant-a"])).toBe(true);
  });

  it("pass views hide visitor and driver phones of other plants from plant-limited HR", async () => {
    access.rows = [{ locationId: "plant-a", location: { companyId: "c" } }];
    const hr = { sub: "u-hr2", companyId: "c", role: "HR", employeeId: null };
    const client = { location: { findMany: async () => [] }, employee: { findMany: async () => [] } } as never;
    const now = new Date();
    const visitor = { id: "v", name: "Visitor", organisation: null, idType: null, idNumberLast4: null, blacklisted: false, phone: "9876543210" };
    const row = (locationId: string) => ({
      id: `p-${locationId}`, passNo: "VIS/1", status: "APPROVED", purpose: "Meet", expectedAt: now, validTo: now, safetyBriefed: false, itemsJson: [],
      checkInAt: null, checkOutAt: null, createdAt: now, approvalRequestId: null, locationId, hostEmployeeId: "e-x", createdById: "u-x", visitorId: "v", visitor,
    });
    const views = await visitorPassViews(client, hr, null, [row("plant-a"), row("plant-b")] as never, now);
    expect(views.map((v) => v.visitor.phone)).toEqual(["9876543210", null]);
    const vehicle = (locationId: string) => ({ ...row(locationId), vehicleNo: "MH01AB1234", vehicleType: "TRUCK", driverName: "D", driverPhone: "9123456780", transporter: null, materialJson: [], inAt: null, outAt: null, inWeightKg: null, outWeightKg: null });
    const vehicles = await vehiclePassViews(client, hr, null, [vehicle("plant-a"), vehicle("plant-b")] as never, now);
    expect(vehicles.map((v) => v.driverPhone)).toEqual(["9123456780", null]);
  });
});
