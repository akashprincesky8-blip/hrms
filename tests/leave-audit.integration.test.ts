import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Leave against a real embedded PostgreSQL: the shared day calendar (plant
 * holidays, rotations), the sandwich rule, carry-forward kept in step with
 * the prior year (H2) and the leave-year-end job, monthly accrual, approval
 * over automatic absences (M11), comp-off credits (FIFO and expiry job),
 * pending approvals beyond the history page, permissions and plant scope,
 * and leave-type validation / delete.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as getLeave, POST as applyLeave } from "../src/app/api/leave/route";
import { PATCH as reviewLeave } from "../src/app/api/leave/requests/[id]/route";
import { POST as createType, PATCH as updateType, DELETE as deleteType } from "../src/app/api/leave/types/route";
import { runJob } from "../src/lib/scheduler";
import "../src/lib/jobs/leave-year-end";
import "../src/lib/jobs/comp-off-expiry";

type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_P1: Who = { sub: "u-hrp", role: "HR", employeeId: "e-hrp" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "m" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e" };
const EMP2: Who = { sub: "u-e2", role: "EMPLOYEE", employeeId: "e2" };
const CF: Who = { sub: "u-cf", role: "EMPLOYEE", employeeId: "e-cf" };
const CO: Who = { sub: "u-co", role: "EMPLOYEE", employeeId: "e-co" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const apply = (who: Who, leaveTypeId: string, startDate: string, endDate = startDate, extra: Record<string, unknown> = {}) => {
  as(who);
  return applyLeave(send("POST", "/api/leave", { leaveTypeId, startDate, endDate, reason: "Personal work", ...extra }), undefined);
};
const review = (who: Who, id: string, status: "APPROVED" | "REJECTED" | "CANCELLED") => {
  as(who);
  return reviewLeave(send("PATCH", `/api/leave/requests/${id}`, { status }), { params: Promise.resolve({ id }) });
};
const list = async (who: Who, query = "") => {
  as(who);
  const res = await getLeave(send("GET", `/api/leave${query}`), undefined);
  expect(res.status).toBe(200);
  return res.json();
};
async function created(res: Response) {
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()).request as { id: string; days: string };
}
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("leave audit fixes", () => {
  let t: TestDb;
  const balance = (employeeId: string, leaveTypeId: string, year: number) =>
    shared.db.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });

  beforeAll(async () => {
    t = await startTestDb("leave-audit");
    const db = t.db;
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    await db.location.createMany({ data: [{ id: "p1", companyId: "c", name: "Plant One" }, { id: "p2", companyId: "c", name: "Plant Two" }] });
    await db.shiftType.create({ data: { id: "g", companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", workingDays: 6 } });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrp", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-e2", "EMPLOYEE"), user("u-cf", "EMPLOYEE"), user("u-co", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrp", locationId: "p1" } });
    const employee = (id: string, userId: string | null, extra: Record<string, unknown> = {}) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, defaultShiftId: "g", locationId: "p1", ...extra });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-hrp", "u-hrp"), employee("m", "u-mgr"),
      employee("e2", "u-e2", { locationId: "p2" }), employee("e3", null), employee("e-ye", null, { dateOfJoining: new Date("2031-01-01") }),
    ] });
    await db.employee.createMany({ data: [
      employee("e", "u-emp", { managerId: "m" }),
      employee("e-cf", "u-cf", { managerId: "m", dateOfJoining: new Date("2031-01-01") }),
      employee("e-co", "u-co", { managerId: "m", dateOfJoining: new Date("2031-01-01") }),
    ] });
    await db.leaveType.createMany({ data: [
      { id: "lt-sl", companyId: "c", name: "Sick Leave", code: "SL", annualQuota: 300 },
      { id: "lt-cl", companyId: "c", name: "Casual Leave", code: "CL", annualQuota: 12, sandwichRule: true },
      { id: "lt-el", companyId: "c", name: "Earned Leave", code: "EL", annualQuota: 10, isCarryForward: true, maxCarryForward: 15 },
      { id: "lt-co", companyId: "c", name: "Comp Off", code: "CO", annualQuota: 0 },
      { id: "lt-ml", companyId: "c", name: "Monthly Leave", code: "ML", annualQuota: 12, accrualPerMonth: 1, accrualMode: "MONTHLY" },
    ] });
  }, 240_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  it("counts leave days on the shared calendar: plant holidays and rotation week-offs are not charged (H3)", async () => {
    await shared.db.plantHoliday.create({ data: { companyId: "c", locationId: "p1", name: "Plant day", date: d("2031-01-08") } });
    // Mon-Sat: e (plant one) loses the plant holiday, e2 (plant two) does not.
    expect(Number((await created(await apply(EMP, "lt-sl", "2031-01-06", "2031-01-11"))).days)).toBe(5);
    expect(Number((await created(await apply(EMP2, "lt-sl", "2031-01-06", "2031-01-11"))).days)).toBe(6);

    // Rotation: 2 days on, 1 off -> Mon, Tue, Thu, Fri worked; Wed and Sat off.
    const rotation = await shared.db.shiftRotation.create({ data: { companyId: "c", name: "Two on one off", patternJson: [{ shiftTypeId: "g", days: 2 }, { shiftTypeId: null, days: 1 }], cycleDays: 3 } });
    await shared.db.rotationAssignment.create({ data: { rotationId: rotation.id, employeeId: "e", startDate: d("2031-02-03"), endDate: d("2031-02-08") } });
    const rotated = await created(await apply(EMP, "lt-sl", "2031-02-03", "2031-02-08"));
    expect(Number(rotated.days)).toBe(4);
    // Approval checks the same calendar and records leave only on working days.
    expect((await review(MGR, rotated.id, "APPROVED")).status).toBe(200);
    const rows = await shared.db.attendanceRecord.findMany({ where: { employeeId: "e", date: { gte: d("2031-02-03"), lte: d("2031-02-08") } }, orderBy: { date: "asc" } });
    expect(rows.map((r) => r.date.toISOString().slice(0, 10))).toEqual(["2031-02-03", "2031-02-04", "2031-02-06", "2031-02-07"]);
  });

  it("charges week-offs between two leave days only for types with the sandwich rule (G1)", async () => {
    // Fri-Mon around Sunday: CL (sandwich) 4 days, SL 3 days.
    const sandwich = await created(await apply(EMP, "lt-cl", "2031-03-07", "2031-03-10"));
    expect(Number(sandwich.days)).toBe(4);
    expect(Number((await created(await apply(EMP2, "lt-sl", "2031-03-07", "2031-03-10"))).days)).toBe(3);
    // A week-off at the end of the range is not between two leave days.
    expect(Number((await created(await apply(EMP, "lt-cl", "2031-03-15", "2031-03-16"))).days)).toBe(1);
    expect((await review(MGR, sandwich.id, "APPROVED")).status).toBe(200);
    expect(Number((await balance("e", "lt-cl", 2031))!.used)).toBe(4);
    // Attendance keeps the Sunday as a week-off.
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e", date: { gte: d("2031-03-07"), lte: d("2031-03-10") }, status: "ON_LEAVE" } })).toBe(3);
  });

  it("turns automatic absences into leave on approval and refuses over a manual absence (M11)", async () => {
    await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e", date: d("2031-04-07"), status: "ABSENT", source: "PWA" } });
    const first = await created(await apply(EMP, "lt-sl", "2031-04-07", "2031-04-08"));
    expect((await review(MGR, first.id, "APPROVED")).status).toBe(200);
    const days = await shared.db.attendanceRecord.findMany({ where: { employeeId: "e", date: { in: [d("2031-04-07"), d("2031-04-08")] } } });
    expect(days.map((r) => r.status)).toEqual(["ON_LEAVE", "ON_LEAVE"]);

    await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e", date: d("2031-04-15"), status: "ABSENT", source: "MANUAL" } });
    const second = await created(await apply(EMP, "lt-sl", "2031-04-14", "2031-04-15"));
    const refused = await review(MGR, second.id, "APPROVED");
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("2031-04-15");
    expect((await shared.db.leaveRequest.findUniqueOrThrow({ where: { id: second.id } })).status).toBe("PENDING");
    expect((await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e", date: d("2031-04-15") } } })).status).toBe("ABSENT");
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e", date: d("2031-04-14") } })).toBe(0);
  });

  it("keeps next year's carry-forward in step with the prior year's balance (H2)", async () => {
    const cf = async () => Number((await balance("e-cf", "lt-el", 2032))!.carriedForward);
    const one = await created(await apply(CF, "lt-el", "2031-05-05"));
    await created(await apply(CF, "lt-el", "2032-01-05"));
    expect(await cf()).toBe(9);
    const three = await created(await apply(CF, "lt-el", "2031-05-12", "2031-05-14"));
    expect(await cf()).toBe(6); // the 2031 application took the days back out of 2032
    expect((await review(MGR, three.id, "REJECTED")).status).toBe(200);
    expect(await cf()).toBe(9);
    expect((await review(MGR, one.id, "APPROVED")).status).toBe(200);
    expect(await cf()).toBe(9);
    expect((await review(HR, one.id, "CANCELLED")).status).toBe(200);
    expect(await cf()).toBe(10);

    // 2032: 10 + 10 carried - 1 pending = 19; take 18, then the carried days are spoken for.
    await created(await apply(CF, "lt-el", "2032-02-02", "2032-02-21"));
    const late = await apply(CF, "lt-el", "2031-06-02", "2031-06-06");
    expect(late.status).toBe(400);
    expect((await late.json()).error).toContain("carried forward to 2032");
    expect(await cf()).toBe(10);
    expect(await shared.db.leaveRequest.count({ where: { employeeId: "e-cf", startDate: d("2031-06-02") } })).toBe(0);
  });

  it("opens the new year with carry-forward and monthly accrual, idempotently (leave-year-end)", async () => {
    await shared.db.leaveBalance.createMany({ data: [
      { employeeId: "e-ye", leaveTypeId: "lt-el", year: 2031, entitled: 10, used: 4 },
      { employeeId: "e-ye", leaveTypeId: "lt-ml", year: 2031, entitled: 5, used: 2 },
      { employeeId: "e-ye", leaveTypeId: "lt-ml", year: 2032, entitled: 0 },
    ] });
    const run = (now: string) => runJob("leave-year-end", { triggeredBy: "MANUAL", companyId: "c", now: new Date(now) });
    const first = await run("2032-01-02T06:00:00Z");
    expect(first.runs[0].status).toBe("SUCCESS");
    expect(first.runs[0].result).toMatchObject({ year: 2032 });
    const el = await balance("e-ye", "lt-el", 2032);
    expect([Number(el!.entitled), Number(el!.carriedForward)]).toEqual([10, 6]);
    // Monthly: last year is brought up to the full 12 before the year closes.
    expect(Number((await balance("e-ye", "lt-ml", 2031))!.entitled)).toBe(12);
    expect(Number((await balance("e-ye", "lt-ml", 2032))!.entitled)).toBe(0);
    // e-cf already had 2032: its carry-forward is unchanged.
    expect(Number((await balance("e-cf", "lt-el", 2032))!.carriedForward)).toBe(10);

    const second = await run("2032-01-02T06:00:00Z");
    expect(second.runs[0].result).toMatchObject({ opened: 0, refreshed: 0 });
    expect(await shared.db.leaveBalance.count({ where: { employeeId: "e-ye", leaveTypeId: "lt-el" } })).toBe(2);
    expect(Number((await balance("e-ye", "lt-el", 2032))!.carriedForward)).toBe(6);

    // Three months completed by mid-April: 3 days accrued.
    await run("2032-04-15T06:00:00Z");
    expect(Number((await balance("e-ye", "lt-ml", 2032))!.entitled)).toBe(3);
  });

  it("does not credit a monthly-accrual type up front (G3)", async () => {
    // No month of 2031 has completed yet, so nothing has accrued.
    const res = await apply(CF, "lt-ml", "2031-06-02");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("available 0");
  });

  it("consumes comp-off credits oldest first and lapses expired ones (G2)", async () => {
    await shared.db.compOffCredit.createMany({ data: [
      { id: "cr-a", companyId: "c", employeeId: "e-co", leaveTypeId: "lt-co", earnedOn: d("2031-01-05"), expiresOn: d("2031-01-20"), days: 2 },
      { id: "cr-b", companyId: "c", employeeId: "e-co", leaveTypeId: "lt-co", earnedOn: d("2031-01-10"), expiresOn: d("2031-04-10"), days: 1 },
    ] });
    await shared.db.leaveBalance.create({ data: { employeeId: "e-co", leaveTypeId: "lt-co", year: 2031, entitled: 3 } });
    const credit = (id: string) => shared.db.compOffCredit.findUniqueOrThrow({ where: { id } });

    const first = await created(await apply(CO, "lt-co", "2031-01-14"));
    expect((await review(MGR, first.id, "APPROVED")).status).toBe(200);
    expect([Number((await credit("cr-a")).usedDays), Number((await credit("cr-b")).usedDays)]).toEqual([1, 0]);

    const expire = (now: string) => runJob("comp-off-expiry", { triggeredBy: "MANUAL", companyId: "c", now: new Date(now) });
    const run = await expire("2031-01-25T06:00:00Z");
    expect(run.runs[0].result).toMatchObject({ lapsedDays: 1, credits: 1 });
    expect(Number((await credit("cr-a")).expiredDays)).toBe(1);
    expect(Number((await balance("e-co", "lt-co", 2031))!.entitled)).toBe(2);
    expect(await shared.db.auditLog.count({ where: { action: "COMP_OFF_EXPIRED" } })).toBe(1);
    expect(await shared.db.notification.count({ where: { userId: "u-co", type: "LEAVE", title: { contains: "comp-off" } } })).toBe(1);
    // Idempotent.
    expect((await expire("2031-01-26T06:00:00Z")).runs[0].result).toMatchObject({ lapsedDays: 0 });
    expect(Number((await credit("cr-a")).expiredDays)).toBe(1);
    expect(await shared.db.auditLog.count({ where: { action: "COMP_OFF_EXPIRED" } })).toBe(1);

    // A pending application holds the last credit past its expiry until decided.
    const second = await created(await apply(CO, "lt-co", "2031-04-14"));
    await expire("2031-04-20T06:00:00Z");
    expect(Number((await credit("cr-b")).expiredDays)).toBe(0);
    expect((await review(MGR, second.id, "APPROVED")).status).toBe(200);
    expect(Number((await credit("cr-b")).usedDays)).toBe(1);
    // Reversal gives the day back to the credit; it then lapses.
    expect((await review(HR, second.id, "CANCELLED")).status).toBe(200);
    expect(Number((await credit("cr-b")).usedDays)).toBe(0);
    await expire("2031-04-21T06:00:00Z");
    expect(Number((await credit("cr-b")).expiredDays)).toBe(1);
    expect(Number((await balance("e-co", "lt-co", 2031))!.entitled)).toBe(1);
  });

  it("lists every pending approval beyond the history page, and pages the history (UI)", async () => {
    const base = d("2033-01-03").getTime();
    await shared.db.leaveRequest.createMany({ data: Array.from({ length: 230 }, (_, i) => {
      const date = new Date(base + i * 86_400_000);
      return { employeeId: "e3", leaveTypeId: "lt-sl", startDate: date, endDate: date, days: 1, reason: "Bulk", status: "PENDING" as const };
    }) });
    const first = await list(HR);
    expect(first.pendingCount).toBeGreaterThanOrEqual(230);
    expect(first.pending).toHaveLength(first.pendingCount);
    expect(first.requests).toHaveLength(50);
    expect(first.total).toBeGreaterThan(230);
    const second = await list(HR, "?page=2");
    expect(second.requests).toHaveLength(50);
    expect(second.requests[0].id).not.toBe(first.requests[0].id);
    expect(new Set([...first.requests, ...second.requests].map((r: { id: string }) => r.id)).size).toBe(100);
  });

  it("scopes approvals to the approver's team and plants, and enforces leave permissions (M1/M2)", async () => {
    const theirs = await created(await apply(EMP2, "lt-sl", "2031-07-07"));
    const ours = await created(await apply(EMP, "lt-sl", "2031-07-07"));
    const ids = (body: { pending: { id: string }[] }) => body.pending.map((p) => p.id);

    // HR limited to plant one does not see or decide plant two.
    expect(ids(await list(HR_P1))).toContain(ours.id);
    expect(ids(await list(HR_P1))).not.toContain(theirs.id);
    expect((await review(HR_P1, theirs.id, "APPROVED")).status).toBe(404);
    // The manager sees the team only.
    expect(ids(await list(MGR))).toContain(ours.id);
    expect(ids(await list(MGR))).not.toContain(theirs.id);
    expect((await review(MGR, theirs.id, "APPROVED")).status).toBe(404);
    // An employee cannot decide or see another's request.
    expect((await review(EMP, theirs.id, "REJECTED")).status).toBe(404);
    expect((await list(EMP)).isApprover).toBe(false);

    // Permission overrides take effect.
    await shared.db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "leave.approve", scope: "NONE" } });
    expect((await list(HR)).isApprover).toBe(false);
    expect((await review(HR, theirs.id, "APPROVED")).status).toBe(404);
    await shared.db.rolePermission.deleteMany({});
    expect((await review(HR, theirs.id, "APPROVED")).status).toBe(200);

    await shared.db.rolePermission.create({ data: { companyId: "c", role: "EMPLOYEE", permission: "leave.apply", scope: "NONE" } });
    expect((await apply(EMP, "lt-sl", "2031-07-14")).status).toBe(403);
    await shared.db.rolePermission.deleteMany({});

    await shared.db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "leave.types.manage", scope: "NONE" } });
    as(HR);
    expect((await createType(send("POST", "/api/leave/types", { name: "Blocked", code: "BL" }), undefined)).status).toBe(403);
    await shared.db.rolePermission.deleteMany({});
  });

  it("validates leave-type days to two decimals, accrual mode and sandwich rule, and deletes only unused types (D3/D4)", async () => {
    as(ADMIN);
    const post = (body: unknown) => createType(send("POST", "/api/leave/types", body), undefined);
    const ok = await post({ name: "Paternity", code: "PT", annualQuota: 5.5, accrualPerMonth: 1.75, accrualMode: "MONTHLY", sandwichRule: true });
    expect(ok.status, await ok.clone().text()).toBe(201);
    const { leaveType } = await ok.json();
    expect(leaveType).toMatchObject({ accrualPerMonth: 1.75, annualQuota: 5.5, accrualMode: "MONTHLY", sandwichRule: true });
    expect((await post({ name: "Fraction", code: "FR", accrualPerMonth: 1.755 })).status).toBe(400);
    expect((await post({ name: "No rate", code: "NR", accrualMode: "MONTHLY" })).status).toBe(400);
    expect((await post({ name: "Bad mode", code: "BM", accrualMode: "WEEKLY" })).status).toBe(400);
    expect((await updateType(send("PATCH", "/api/leave/types?id=lt-sl", { accrualMode: "MONTHLY" }), undefined)).status).toBe(400);
    const switched = await updateType(send("PATCH", "/api/leave/types?id=lt-cl", { sandwichRule: false }), undefined);
    expect((await switched.json()).leaveType.sandwichRule).toBe(false);

    // Comp-off credits (and requests / balances) keep a type in use.
    await shared.db.compOffCredit.create({ data: { companyId: "c", employeeId: "e", leaveTypeId: "lt-co", earnedOn: d("2031-09-01"), days: 1 } });
    const blocked = await deleteType(send("DELETE", "/api/leave/types?id=lt-co"), undefined);
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toContain("comp-off credit");
    expect((await deleteType(send("DELETE", `/api/leave/types?id=${leaveType.id}`), undefined)).status).toBe(200);
    expect(await shared.db.leaveType.count({ where: { id: leaveType.id } })).toBe(0);
  });

  it("refuses leave in a locked attendance month and a full day the employee already punched in (B08/B09)", async () => {
    const period = await shared.db.attendancePeriod.create({ data: { companyId: "c", month: "2032-01", locationId: "p1", status: "LOCKED" } });
    try {
      const locked = await apply(EMP, "lt-cl", "2032-01-12");
      expect(locked.status).toBe(409);
      expect((await locked.json()).error).toContain("2032-01 is locked");
      // Another plant's lock does not apply.
      await created(await apply(EMP2, "lt-cl", "2032-01-12"));
    } finally {
      await shared.db.attendancePeriod.delete({ where: { id: period.id } });
    }

    await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e", date: d("2032-02-10"), status: "PRESENT", source: "PWA", checkInAt: new Date("2032-02-10T03:30:00.000Z") } });
    const worked = await apply(EMP, "lt-cl", "2032-02-09", "2032-02-11");
    expect(worked.status).toBe(409);
    expect((await worked.json()).error).toContain("You punched in on 2032-02-10");
    // Half a day of leave on that day is still possible.
    await created(await apply(EMP, "lt-cl", "2032-02-10", "2032-02-10", { isHalfDay: true }));
  });

  it("needs the employee's own document for a leave type that requires one, before approval (B04)", async () => {
    await shared.db.leaveType.create({ data: { id: "lt-med", companyId: "c", name: "Medical Leave", code: "MED", annualQuota: 30, requiresDocument: true } });
    const doc = (id: string, employeeId: string) => shared.db.document.create({ data: { id, companyId: "c", ownerKind: "EMPLOYEE", employeeId, name: "Leave: Medical Leave", category: "Leave: Medical Leave", fileUrl: `/api/documents?id=${id}`, mime: "application/pdf" } });
    await doc("doc-e", "e");
    await doc("doc-e2", "e2");

    const missing = await apply(EMP, "lt-med", "2032-03-02");
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toContain("needs a supporting document");
    // Someone else's document cannot be attached.
    expect((await apply(EMP, "lt-med", "2032-03-02", "2032-03-02", { documentId: "doc-e2" })).status).toBe(400);
    const withDoc = await created(await apply(EMP, "lt-med", "2032-03-02", "2032-03-02", { documentId: "doc-e" }));
    expect((await shared.db.leaveRequest.findUnique({ where: { id: withDoc.id } }))!.attachmentUrl).toBe("/api/documents?id=doc-e");
    const pending = (await list(MGR)).pending as { id: string; attachmentUrl: string | null }[];
    expect(pending.find((p) => p.id === withDoc.id)?.attachmentUrl).toBe("/api/documents?id=doc-e");
    expect((await list(MGR)).canOpenAttachments).toBe(false);
    expect((await list(HR)).canOpenAttachments).toBe(true);
    expect((await review(MGR, withDoc.id, "APPROVED")).status).toBe(200);

    // An older request without a document: the manager cannot approve it; HR can, with a note.
    const legacy = await shared.db.leaveRequest.create({ data: { employeeId: "e", leaveTypeId: "lt-med", startDate: d("2032-03-09"), endDate: d("2032-03-09"), days: 1, reason: "Fever", status: "PENDING" } });
    await shared.db.leaveBalance.update({ where: { employeeId_leaveTypeId_year: { employeeId: "e", leaveTypeId: "lt-med", year: 2032 } }, data: { pending: { increment: 1 } } });
    expect((await review(MGR, legacy.id, "APPROVED")).status).toBe(409);
    expect((await review(HR, legacy.id, "APPROVED")).status).toBe(400);
    as(HR);
    const noted = await reviewLeave(send("PATCH", `/api/leave/requests/${legacy.id}`, { status: "APPROVED", note: "Certificate seen on paper" }), { params: Promise.resolve({ id: legacy.id }) });
    expect(noted.status, await noted.clone().text()).toBe(200);
  });

  it("never leaves a negative pending balance after a decision (B03)", async () => {
    const request = await created(await apply(EMP, "lt-el", "2032-04-06"));
    // A balance that missed the pending increment (an old seed) still ends at zero, not -1.
    await shared.db.leaveBalance.update({ where: { employeeId_leaveTypeId_year: { employeeId: "e", leaveTypeId: "lt-el", year: 2032 } }, data: { pending: 0 } });
    expect((await review(MGR, request.id, "REJECTED")).status).toBe(200);
    expect(Number((await balance("e", "lt-el", 2032))!.pending)).toBe(0);
  });
});
