import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

test.describe("tenant isolation regressions", () => {
  let companyId = "";
  let employeeId = "";
  let leaveRequestId = "";
  let overtimeId = "";
  let regularizationId = "";

  test.beforeAll(async () => {
    const suffix = Date.now().toString(36);
    const company = await db.company.create({ data: { name: "Isolation Co", code: `ISO-${suffix}` } });
    companyId = company.id;
    const employee = await db.employee.create({
      data: {
        companyId, employeeCode: "ISO001", firstName: "Other", lastName: "Tenant",
        email: `other-${suffix}@example.test`, dateOfJoining: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    employeeId = employee.id;
    const leaveType = await db.leaveType.create({ data: { companyId, name: "Other Leave", code: "OL", annualQuota: 2 } });
    leaveRequestId = (await db.leaveRequest.create({
      data: {
        employeeId, leaveTypeId: leaveType.id, startDate: new Date("2026-11-03T00:00:00.000Z"),
        endDate: new Date("2026-11-03T00:00:00.000Z"), days: 1, reason: "Tenant isolation test",
      },
    })).id;
    overtimeId = (await db.overtimeLog.create({
      data: { companyId, employeeId, date: new Date("2026-11-04T00:00:00.000Z"), plannedMinutes: 60, reason: "Tenant isolation test", status: "PENDING" },
    })).id;
    regularizationId = (await db.regularizationRequest.create({
      data: {
        employeeId, date: new Date("2026-11-05T00:00:00.000Z"), checkInAt: new Date("2026-11-05T03:30:00.000Z"),
        checkOutAt: new Date("2026-11-05T12:30:00.000Z"), reason: "Tenant isolation test",
      },
    })).id;
  });

  test.afterAll(async () => {
    if (companyId) await db.company.delete({ where: { id: companyId } });
    await db.$disconnect();
  });

  test("company A cannot read or approve company B records", async ({ request }) => {
    expect((await request.get(`/api/employees/${employeeId}`)).status()).toBe(404);
    expect((await request.patch(`/api/leave/requests/${leaveRequestId}`, { data: { status: "APPROVED" } })).status()).toBe(404);
    expect((await request.patch(`/api/overtime/${overtimeId}`, { data: { status: "APPROVED", actualMinutes: 60 } })).status()).toBe(404);
    expect((await request.patch("/api/attendance/regularize", { data: { id: regularizationId, status: "APPROVED" } })).status()).toBe(404);
  });
});
