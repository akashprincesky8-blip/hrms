import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Time & attendance audit (group B) fixes, against a real database:
 *  - B05: a day below the company's half-day minimum is ABSENT for review,
 *    never a paid HALF_DAY; the minimum is a setting (Settings → Rule engines);
 *  - B07: a manager signs off a department only when they manage everyone in it;
 *  - B10: no overtime pre-approval on a day of approved full-day leave;
 *  - B12/B13: an HR correction closes the day's pending regularization, and
 *    the day's lock state is returned so the form can be disabled;
 *  - B19: swap colleagues come from the same department, none on a leave day;
 *  - B29: a site with a bad latitude says which field is wrong.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "EMPLOYEE",
  sub: "u",
  employeeId: "e" as string | undefined,
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
const sessionFor = () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => sessionFor(),
  getPunchSession: async () => sessionFor(),
  signSession: async () => "test-token",
  SESSION_COOKIE: "nupurhrms_session",
  TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as checkIn } from "../src/app/api/attendance/check-in/route";
import { POST as checkOut } from "../src/app/api/attendance/check-out/route";
import { PATCH as patchSettings } from "../src/app/api/settings/route";
import { POST as requestOvertime } from "../src/app/api/overtime/route";
import { GET as viewCorrections, POST as correct } from "../src/app/api/attendance/corrections/route";
import { GET as listSwaps, POST as requestSwap } from "../src/app/api/shifts/swaps/route";
import { POST as fieldPost } from "../src/app/api/field/route";
import { requiredDepartments, verifyCapacities } from "../src/lib/attendance-lock";
import { getCompanySettings } from "../src/lib/attendance";
import { DEFAULT_LATE_RULES } from "../src/lib/rules";
import { addCalendarDays, dateOnlyInTimeZone, zonedDateTimeToUtc } from "../src/lib/utils";

const TZ = "Asia/Kolkata";
const at = (date: string, time: string, seconds = 0) => new Date(zonedDateTimeToUtc(date, time, TZ)!.getTime() + seconds * 1000);
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const req = (method: string, path: string, data?: unknown) =>
  new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: unknown, request: Request) => (handler as (r: Request, c: unknown) => Promise<Response>)(request, undefined);
const as = (role: string, sub: string, employeeId?: string) => { shared.role = role; shared.sub = sub; shared.employeeId = employeeId; };

describe("time & attendance audit fixes (group B)", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await startTestDb("time-attendance-b");
    shared.db = t.db;
  }, 180_000);

  beforeEach(async () => {
    as("EMPLOYEE", "u", "e");
    const db = shared.db;
    // Unlock first: the lock trigger refuses deletes inside a locked month.
    await db.attendancePeriod.deleteMany({});
    await db.rateLimitBucket.deleteMany({});
    await db.notification.deleteMany({});
    await db.auditLog.deleteMany({});
    await db.attendanceCorrection.deleteMany({});
    await db.regularizationRequest.deleteMany({});
    await db.attendanceRecord.deleteMany({});
    await db.overtimeLog.deleteMany({});
    await db.shiftSwapRequest.deleteMany({});
    await db.leaveRequest.deleteMany({});
    await db.leaveType.deleteMany({});
    await db.workSite.deleteMany({});
    await db.client.deleteMany({});
    await db.shiftAssignment.deleteMany({});
    await db.employee.deleteMany({});
    await db.department.deleteMany({});
    await db.location.deleteMany({});
    await db.user.deleteMany({});
    await db.shiftType.deleteMany({});
    await db.companySettings.deleteMany({});
    await db.company.deleteMany({});

    await db.company.create({ data: { id: "c", name: "Company", code: "C", timezone: TZ } });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    await db.location.create({ data: { id: "plant", companyId: "c", name: "Plant A" } });
    await db.department.createMany({ data: [{ id: "d-ops", companyId: "c", name: "Operations", code: "OPS" }, { id: "d-mnt", companyId: "c", name: "Maintenance", code: "MNT" }] });
    const shift = await db.shiftType.create({ data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 } });
    const night = await db.shiftType.create({ data: { companyId: "c", name: "Second", code: "S", startTime: "14:00", endTime: "22:00", graceMinutes: 10, breakMinutes: 30, workingDays: 7 } });
    const user = (id: string, role: string) => ({ id, companyId: "c", email: `${id}@example.test`, passwordHash: "x", role: role as never });
    await db.user.createMany({ data: [user("u", "EMPLOYEE"), user("hr-user", "HR"), user("admin-user", "ADMIN"), user("mate-user", "EMPLOYEE"), user("other-user", "EMPLOYEE")] });
    const person = (id: string, userId: string | null, departmentId: string | null, defaultShiftId: string | null, managerId: string | null = null) => ({
      id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`,
      dateOfJoining: new Date("2020-01-01"), userId, departmentId, locationId: "plant", defaultShiftId, managerId,
    });
    await db.employee.create({ data: person("hr", "hr-user", null, shift.id) });
    await db.employee.create({ data: person("e", "u", "d-ops", shift.id, "hr") });
    await db.employee.createMany({ data: [person("mate", "mate-user", "d-ops", night.id), person("other", "other-user", "d-mnt", night.id)] });
    await db.shiftAssignment.create({ data: { employeeId: "e", shiftTypeId: shift.id, startDate: new Date("2020-01-01") } });
  }, 60_000);

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await shared.db?.$disconnect();
    await t?.stop();
  }, 180_000);

  // ---------- B05 ----------

  it("B05: a check-out seconds after the check-in is ABSENT for review, not a paid half day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-21", "09:00") });
    expect((await call(checkIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    vi.setSystemTime(at("2026-12-21", "09:00", 7));
    const out = await call(checkOut, req("POST", "/api/attendance/check-out", {}));
    expect(out.status).toBe(200);
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.status).toBe("ABSENT");
    expect(record.workedMinutes).toBe(0);
    expect(record.notes).toMatch(/below the 120 min minimum for a half day/);
  });

  it("B05: above the minimum a short day stays HALF_DAY; the minimum is a company setting", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-21", "09:00") });
    expect((await call(checkIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    vi.setSystemTime(at("2026-12-21", "12:00"));
    expect((await call(checkOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    expect((await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } })).status).toBe("HALF_DAY");

    // HR raises the minimum to 4 hours in Settings → Rule engines.
    as("ADMIN", "admin-user");
    const saved = await call(patchSettings, req("PATCH", "/api/settings", { lateRules: { ...DEFAULT_LATE_RULES, minHalfDayMinutes: 240 } }));
    expect(saved.status).toBe(200);
    expect((await getCompanySettings("c")).lateRules.minHalfDayMinutes).toBe(240);
    expect((await call(patchSettings, req("PATCH", "/api/settings", { lateRules: { ...DEFAULT_LATE_RULES, minHalfDayMinutes: -1 } }))).status).toBe(400);

    as("EMPLOYEE", "u", "e");
    vi.setSystemTime(at("2026-12-22", "09:00"));
    expect((await call(checkIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    vi.setSystemTime(at("2026-12-22", "12:00"));
    expect((await call(checkOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    const second = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e", date: day("2026-12-22") } });
    expect(second.status).toBe("ABSENT");
    expect(second.workedMinutes).toBe(180);
  });

  it("B05: on a short shift more than half the shift stays PRESENT even below the minimum", async () => {
    const short = await shared.db.shiftType.create({ data: { companyId: "c", name: "Short", code: "SH", startTime: "09:00", endTime: "12:00", graceMinutes: 10, breakMinutes: 0, workingDays: 7 } });
    await shared.db.shiftAssignment.deleteMany({ where: { employeeId: "e" } });
    await shared.db.shiftAssignment.create({ data: { employeeId: "e", shiftTypeId: short.id, startDate: new Date("2020-01-01") } });
    await shared.db.employee.update({ where: { id: "e" }, data: { defaultShiftId: short.id } });
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-21", "09:00") });
    expect((await call(checkIn, req("POST", "/api/attendance/check-in", {}))).status).toBe(200);
    vi.setSystemTime(at("2026-12-21", "10:50"));
    expect((await call(checkOut, req("POST", "/api/attendance/check-out", {}))).status).toBe(200);
    // 110 of 180 minutes: above half the shift, so not demoted although below the 120 min minimum.
    const record = await shared.db.attendanceRecord.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(record.workedMinutes).toBe(110);
    expect(record.status).toBe("PRESENT");
  });

  // ---------- B07 ----------

  it("B07: a manager signs off a department only when every rostered person in it is their report", async () => {
    // e manages mate (d-ops) and other (d-mnt). d-ops also has e itself; d-mnt
    // gets a second person e does not manage.
    await shared.db.employee.updateMany({ where: { id: { in: ["mate", "other"] } }, data: { managerId: "e" } });
    const month = "2026-11";
    const session = { sub: "u", role: "MANAGER" as const, companyId: "c", employeeId: "e" };
    let departments = await requiredDepartments(shared.db, "c", month, null);
    let capacities = await verifyCapacities(shared.db, session, month, null, departments, false);
    expect(capacities.get("d-ops")).toBe("MANAGER"); // e + their report mate = everyone
    expect(capacities.get("d-mnt")).toBe("MANAGER"); // only other, their report

    await shared.db.employee.create({ data: { id: "stranger", companyId: "c", employeeCode: "STRANGER", firstName: "S", lastName: "P", email: "s@example.test", dateOfJoining: new Date("2020-01-01"), departmentId: "d-mnt", locationId: "plant" } });
    departments = await requiredDepartments(shared.db, "c", month, null);
    capacities = await verifyCapacities(shared.db, session, month, null, departments, false);
    expect(capacities.get("d-ops")).toBe("MANAGER");
    expect(capacities.has("d-mnt")).toBe(false); // stranger is not e's report
    // HR on behalf is unchanged.
    expect((await verifyCapacities(shared.db, session, month, null, departments, true)).get("d-mnt")).toBe("ON_BEHALF");
  });

  // ---------- B10 ----------

  it("B10: refuses an overtime request on a day of approved full-day leave", async () => {
    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Sick", code: "SL" } });
    await shared.db.leaveRequest.create({ data: { employeeId: "e", leaveTypeId: type.id, startDate: day("2026-12-28"), endDate: day("2026-12-29"), days: 2, reason: "Fever", status: "APPROVED" } });
    const onLeave = await call(requestOvertime, req("POST", "/api/overtime", { date: "2026-12-29", plannedMinutes: 60, reason: "Die maintenance" }));
    expect(onLeave.status).toBe(409);
    expect((await onLeave.json()).error).toMatch(/approved leave/);
    // A pending leave or a normal day is still fine.
    const working = await call(requestOvertime, req("POST", "/api/overtime", { date: "2026-12-30", plannedMinutes: 60, reason: "Die maintenance" }));
    expect(working.status).toBe(201);
  });

  // ---------- B12 / B13 ----------

  it("B12: an HR correction closes the day's pending regularization; B13: the day's lock state is returned", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("2026-12-26", "12:00") });
    await shared.db.regularizationRequest.create({
      data: { employeeId: "e", date: day("2026-12-12"), checkInAt: at("2026-12-12", "09:00"), checkOutAt: at("2026-12-12", "18:00"), reason: "Biometric was offline" },
    });
    as("HR", "hr-user", "hr");
    const view = await (await call(viewCorrections, req("GET", "/api/attendance/corrections?employeeId=e&date=2026-12-12"))).json();
    expect(view.pendingRegularization).toMatchObject({ reason: "Biometric was offline" });
    expect(view.locked).toBeNull();

    const saved = await call(correct, req("POST", "/api/attendance/corrections", { employeeId: "e", date: "2026-12-12", status: "PRESENT", reason: "Supervisor register confirms full shift" }));
    expect(saved.status).toBe(201);
    expect((await saved.json()).regularizationsClosed).toBe(1);
    const reg = await shared.db.regularizationRequest.findFirstOrThrow({ where: { employeeId: "e" } });
    expect(reg.status).toBe("CANCELLED");
    expect(reg.reviewNote).toMatch(/HR corrected this day/);
    expect((await (await call(viewCorrections, req("GET", "/api/attendance/corrections?employeeId=e&date=2026-12-12"))).json()).pendingRegularization).toBeNull();

    // A locked attendance month: the GET says so before anyone types a correction.
    await shared.db.attendancePeriod.create({ data: { companyId: "c", month: "2026-11", locationId: null, status: "LOCKED", lockedAt: new Date() } });
    const locked = await (await call(viewCorrections, req("GET", "/api/attendance/corrections?employeeId=e&date=2026-11-10"))).json();
    expect(locked.locked).toMatch(/Attendance for 2026-11 is locked/);
  });

  // ---------- B19 ----------

  it("B19: swap colleagues are from my department, none on my leave day; another department is refused", async () => {
    const today = dateOnlyInTimeZone(new Date(), TZ);
    const date = iso(addCalendarDays(today, 5));
    const colleagues = await (await call(listSwaps, req("GET", `/api/shifts/swaps?view=colleagues&date=${date}`))).json();
    expect(colleagues.colleagues.map((c: { id: string }) => c.id)).toEqual(["mate"]);

    const refused = await call(requestSwap, req("POST", "/api/shifts/swaps", { targetId: "other", date }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/department/);
    expect((await call(requestSwap, req("POST", "/api/shifts/swaps", { targetId: "mate", date }))).status).toBe(201);

    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Casual", code: "CL" } });
    const leaveDay = addCalendarDays(today, 6);
    await shared.db.leaveRequest.create({ data: { employeeId: "e", leaveTypeId: type.id, startDate: leaveDay, endDate: leaveDay, days: 1, reason: "Function", status: "APPROVED" } });
    const onLeave = await (await call(listSwaps, req("GET", `/api/shifts/swaps?view=colleagues&date=${iso(leaveDay)}`))).json();
    expect(onLeave.colleagues).toEqual([]);
    expect(onLeave.reason).toMatch(/approved leave/);
    expect(onLeave.me.status).toBe("LEAVE");
  });

  // ---------- B29 ----------

  it("B29: a client site with an impossible latitude names the field", async () => {
    as("ADMIN", "admin-user");
    const bad = await call(fieldPost, req("POST", "/api/field", { action: "site", clientId: "x", name: "Gate 2", address: "Chakan", lat: 200, lng: 73.86, radius: 300 }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("Latitude must be between -90 and 90");
    const lng = await call(fieldPost, req("POST", "/api/field", { action: "site", clientId: "x", name: "Gate 2", address: "Chakan", lat: 18.7, lng: 500, radius: 300 }));
    expect((await lng.json()).error).toBe("Longitude must be between -180 and 180");
  });
});
