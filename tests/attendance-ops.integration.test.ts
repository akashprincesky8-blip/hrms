import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Attendance operations audit fixes, against the real migrations on a
 * throwaway embedded PostgreSQL (never the developer's database):
 *  - overtime / hour-extension approvals priced like checkout (plant
 *    holidays, night premium) and capped (weekly/monthly caps, punched time);
 *  - overtime and hour extensions read-only in a locked attendance month,
 *    pending hour extensions and worked suspension days as lock exceptions;
 *  - suspension days refused by corrections and regularization;
 *  - regularization keeps a pre-approved overtime request (syncOvertime);
 *  - plant-limited reviewers see and act only on their plants;
 *  - the pending overtime queue is paginated.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", employeeId: "e-hr" as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listOvertime, POST as requestOvertime } from "../src/app/api/overtime/route";
import { PATCH as reviewOvertime } from "../src/app/api/overtime/[id]/route";
import { GET as listExtensions, POST as hourExtension } from "../src/app/api/attendance/hour-extension/route";
import { GET as listRegularizations, POST as regularize, PATCH as reviewRegularization } from "../src/app/api/attendance/regularize/route";
import { GET as listLate, PATCH as reviewLate } from "../src/app/api/attendance/late-adjustments/route";
import { GET as viewCorrections, POST as correct } from "../src/app/api/attendance/corrections/route";
import { POST as shifts } from "../src/app/api/shifts/route";
import { GET as field } from "../src/app/api/field/route";
import { GET as lockView } from "../src/app/api/attendance/lock/route";
import { collectExceptions } from "../src/lib/attendance-lock";

type Who = { sub: string; role: string; employeeId?: string };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hrb", role: "HR" };
const EMP: Who = { sub: "u-a1", role: "EMPLOYEE", employeeId: "e-a1" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };

const d = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** A company-local (Asia/Kolkata) clock time on a day, as UTC. */
const ist = (day: string, hhmm: string) => new Date(new Date(`${day}T${hhmm}:00.000Z`).getTime() - 330 * 60_000);
const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
async function call(handler: (r: Request, c: never) => Promise<Response>, request: Request, ctx?: unknown) {
  const response = await handler(request, ctx as never);
  return { status: response.status, body: await response.json() };
}
const approveOt = (id: string, body: Record<string, unknown> = { status: "APPROVED" }) =>
  call(reviewOvertime as never, send("PATCH", `/api/overtime/${id}`, body), { params: Promise.resolve({ id }) });

describe("attendance operations (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let general = "";
  let night = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-attendance-ops-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    // Distinct multipliers so the category is visible in the rate.
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: { weekdayMultiplier: 1.5, weekOffMultiplier: 2, holidayMultiplier: 3, nightShiftExtra: 0.25 }, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    general = (await db.shiftType.create({ data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 6 } })).id;
    night = (await db.shiftType.create({ data: { companyId: "c", name: "Night", code: "N", startTime: "22:00", endTime: "06:00", breakMinutes: 30, isNightShift: true, workingDays: 6 } })).id;
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-hr", "HR"), user("u-hrb", "HR"), user("u-a1", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "plant-b" } });
    const employee = (id: string, userId: string | null, locationId: string | null) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), userId, locationId, defaultShiftId: general });
    await db.employee.createMany({ data: [employee("e-hr", "u-hr", "plant-a"), employee("e-a1", "u-a1", "plant-a"), employee("e-b1", null, "plant-b")] });
    // Plant A only: a weekday (Tuesday) that is a holiday at that plant.
    await db.plantHoliday.create({ data: { companyId: "c", locationId: "plant-a", name: "Plant day", date: d("2025-06-10") } });
  }, 240_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("prices an overtime approval like checkout: plant holiday and night premium (M1)", async () => {
    as(HR);
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-10"), shiftTypeId: general, checkInAt: ist("2025-06-10", "09:00"), checkOutAt: ist("2025-06-10", "20:00"), workedMinutes: 600, otMinutes: 120, status: "PRESENT" } });
    const holiday = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-10"), shiftTypeId: general, actualMinutes: 120, status: "AUTO_DRAFT", otType: "WEEKDAY", multiplier: 1.5 } });
    const approved = await approveOt(holiday.id);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.log).toMatchObject({ otType: "HOLIDAY", actualMinutes: 120 });
    expect(Number(approved.body.log.multiplier)).toBe(3);

    // A night shift worked on the plant holiday: holiday rate plus the night premium.
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-03"), shiftTypeId: night, checkInAt: ist("2025-06-03", "22:00"), checkOutAt: ist("2025-06-04", "08:00"), workedMinutes: 570, otMinutes: 120, status: "PRESENT" } });
    await db.plantHoliday.create({ data: { companyId: "c", locationId: "plant-a", name: "Second plant day", date: d("2025-06-03") } });
    const nightLog = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-03"), shiftTypeId: night, actualMinutes: 120, status: "AUTO_DRAFT" } });
    const nightApproved = await approveOt(nightLog.id);
    expect(nightApproved.body.log.otType).toBe("HOLIDAY");
    expect(Number(nightApproved.body.log.multiplier)).toBe(3.25);
  });

  it("prices and caps an hour-extension approval (M1, M2)", async () => {
    as(HR);
    // Plant holiday: the paid part lands in the ledger at the holiday rate.
    const holiday = await db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-10"), sessionEnd: ist("2025-06-10", "18:00"), requestedAt: ist("2025-06-10", "19:30"), requestedMinutes: 90, reason: "Dispatch ran late", category: "WEEKDAY" } });
    await db.overtimeLog.deleteMany({ where: { employeeId: "e-a1", date: d("2025-06-10") } });
    const priced = await call(hourExtension as never, send("POST", "/api/attendance/hour-extension", { action: "review", id: holiday.id, approve: true, approvedMinutes: 90 }));
    expect(priced.status, JSON.stringify(priced.body)).toBe(200);
    const ot = await db.overtimeLog.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e-a1", date: d("2025-06-10") } } });
    expect(ot.otType).toBe("HOLIDAY");
    expect(Number(ot.multiplier)).toBe(3);
    expect(ot.actualMinutes).toBe(90);

    // Week of Mon 2025-06-16: 800 of the 840 weekly minutes already approved.
    await db.overtimeLog.createMany({ data: [
      { companyId: "c", employeeId: "e-a1", date: d("2025-06-16"), actualMinutes: 400, status: "APPROVED" },
      { companyId: "c", employeeId: "e-a1", date: d("2025-06-17"), actualMinutes: 400, status: "APPROVED" },
    ] });
    const capped = await db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-18"), sessionEnd: ist("2025-06-18", "18:00"), requestedAt: ist("2025-06-18", "20:00"), requestedMinutes: 120, reason: "Stock count" } });
    const cut = await call(hourExtension as never, send("POST", "/api/attendance/hour-extension", { action: "review", id: capped.id, approve: true, approvedMinutes: 120 }));
    expect(cut.status, JSON.stringify(cut.body)).toBe(200);
    expect(cut.body).toMatchObject({ approvedMinutes: 40, payableMinutes: 40, cappedMinutes: 80 });
    expect((await db.overtimeLog.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e-a1", date: d("2025-06-18") } } })).actualMinutes).toBe(40);
    expect((await db.hourExtensionRequest.findUniqueOrThrow({ where: { id: capped.id } })).approvedMinutes).toBe(40);

    // The week is now full: nothing more can be paid.
    const full = await db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-06-19"), sessionEnd: ist("2025-06-19", "18:00"), requestedAt: ist("2025-06-19", "19:00"), requestedMinutes: 60, reason: "Stock count" } });
    const refused = await call(hourExtension as never, send("POST", "/api/attendance/hour-extension", { action: "review", id: full.id, approve: true }));
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/cap/);
    expect((await db.hourExtensionRequest.findUniqueOrThrow({ where: { id: full.id } })).status).toBe("PENDING");
  });

  it("approves worked overtime only up to the punched minutes and refuses planned requests for worked days (security M5)", async () => {
    as(HR);
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-09-03"), shiftTypeId: general, checkInAt: ist("2025-09-03", "09:00"), checkOutAt: ist("2025-09-03", "19:00"), workedMinutes: 540, otMinutes: 60, status: "PRESENT" } });
    const planned = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-09-03"), plannedMinutes: 180, actualMinutes: 0, status: "PENDING", reason: "Planned" } });
    const typed = await approveOt(planned.id, { status: "APPROVED", actualMinutes: 240 });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    expect(typed.body.log).toMatchObject({ actualMinutes: 60, plannedMinutes: 180, status: "APPROVED" });

    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-09-04"), shiftTypeId: general, checkInAt: ist("2025-09-04", "09:00"), checkOutAt: ist("2025-09-04", "18:00"), workedMinutes: 480, otMinutes: 0, status: "PRESENT" } });
    const none = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-09-04"), plannedMinutes: 120, actualMinutes: 0, status: "PENDING", reason: "Planned" } });
    const nothing = await approveOt(none.id);
    expect(nothing.status).toBe(409);
    expect(nothing.body.error).toMatch(/no overtime/);
    expect((await db.overtimeLog.findUniqueOrThrow({ where: { id: none.id } })).status).toBe("PENDING");

    // A planned request for a day already checked out is refused.
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-09-02"), shiftTypeId: general, checkInAt: ist("2025-09-02", "09:00"), checkOutAt: ist("2025-09-02", "18:00"), workedMinutes: 480, status: "PRESENT" } });
    as(EMP);
    const late = await call(requestOvertime as never, send("POST", "/api/overtime", { date: "2025-09-02", plannedMinutes: 120, reason: "After the fact" }));
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/already worked/);
    // A day not yet worked can still be requested in advance.
    expect((await call(requestOvertime as never, send("POST", "/api/overtime", { date: "2025-09-09", plannedMinutes: 120, reason: "Shutdown work" }))).status).toBe(201);
  });

  it("caps an overtime approval at a published OT rule's daily limit, stricter than the company cap", async () => {
    as(HR);
    // In force for this one day only, so other cases in the file are unaffected.
    await db.statutoryRule.create({ data: { id: "r-ot-day", companyId: "c", kind: "OT", state: null, effectiveFrom: d("2025-10-13"), effectiveTo: d("2025-10-13"), payloadJson: { rateMultiplier: 2, maxHoursPerDay: 1, maxHoursPerWeek: null, maxHoursPerQuarter: null }, sourceRef: "Test notification", status: "PUBLISHED", version: 1, createdById: "u-hr" } });
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-10-13"), shiftTypeId: general, checkInAt: ist("2025-10-13", "09:00"), checkOutAt: ist("2025-10-13", "21:00"), workedMinutes: 660, otMinutes: 180, status: "PRESENT" } });
    const log = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-10-13"), plannedMinutes: 180, actualMinutes: 0, status: "PENDING", reason: "Planned" } });
    const approved = await approveOt(log.id);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.log).toMatchObject({ actualMinutes: 60, status: "APPROVED" });
  });

  it("keeps overtime and hour extensions read-only in a locked month and lists pending extensions as exceptions (M5)", async () => {
    const pending = await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-03-05"), actualMinutes: 90, status: "AUTO_DRAFT" } });
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-03-05"), shiftTypeId: general, checkInAt: ist("2025-03-05", "09:00"), checkOutAt: ist("2025-03-05", "19:30"), workedMinutes: 570, otMinutes: 90, status: "PRESENT" } });
    await db.attendancePeriod.create({ data: { companyId: "c", month: "2025-03", status: "LOCKED", lockedAt: new Date(), lockedById: "u-hr" } });
    const locked = /Attendance for 2025-03 is locked/;

    await expect(db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-03-06"), actualMinutes: 60, status: "APPROVED" } })).rejects.toThrow(locked);
    await expect(db.overtimeLog.update({ where: { id: pending.id }, data: { status: "APPROVED" } })).rejects.toThrow(locked);
    await expect(db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-03-06"), sessionEnd: new Date(), requestedAt: new Date(), requestedMinutes: 60, reason: "Late" } })).rejects.toThrow(locked);
    // Payroll's own flagged transaction (marking overtime paid) still works.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hrms.payroll_write', 'on', true)`;
      await tx.overtimeLog.update({ where: { id: pending.id }, data: { payableMinutes: 90 } });
    });

    as(HR);
    const review = await approveOt(pending.id);
    expect(review.status).toBe(409);
    expect(review.body.error).toMatch(locked);
    as(EMP);
    const ask = await call(requestOvertime as never, send("POST", "/api/overtime", { date: "2025-03-20", plannedMinutes: 60, reason: "Month end" }));
    expect(ask.status).toBe(409);
    expect(ask.body.error).toMatch(locked);
    const extra = await call(hourExtension as never, send("POST", "/api/attendance/hour-extension", { action: "request", date: "2025-03-05", reason: "Stayed for the audit" }));
    expect(extra.status).toBe(409);

    // A pending hour extension blocks preparing / locking its month.
    await db.hourExtensionRequest.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-04-08"), sessionEnd: new Date(), requestedAt: new Date(), requestedMinutes: 45, reason: "Line change" } });
    const exceptions = await collectExceptions(db, "c", "2025-04", null);
    expect(exceptions.counts.HOUR_EXTENSION).toBe(1);
    expect(exceptions.items.map((i) => i.kind)).toContain("HOUR_EXTENSION");
    expect((await collectExceptions(db, "c", "2025-04", "plant-a")).counts.HOUR_EXTENSION).toBe(0);
  });

  it("refuses to correct or regularize a suspension day into a worked day, and flags worked suspension days before the lock", async () => {
    await db.disciplinaryCase.create({ data: {
      companyId: "c", employeeId: "e-a1", caseNo: "DC-1", category: "Misconduct", incidentDate: d("2025-04-28"), description: "Fight on the line",
      createdById: "u-hr", action: "SUSPENSION", status: "DECIDED", actionFrom: d("2025-05-05"), actionTo: d("2025-05-07"),
    } });
    as(HR);
    const present = await call(correct as never, send("POST", "/api/attendance/corrections", { employeeId: "e-a1", date: "2025-05-06", checkIn: "09:00", checkOut: "18:00", reason: "Supervisor says he worked" }));
    expect(present.status).toBe(409);
    expect(present.body.error).toMatch(/suspension/);
    const marked = await call(correct as never, send("POST", "/api/attendance/corrections", { employeeId: "e-a1", date: "2025-05-06", status: "PRESENT", reason: "Supervisor says he worked" }));
    expect(marked.status).toBe(409);
    expect(await db.auditLog.count({ where: { action: "ATTENDANCE_CORRECTION_REFUSED_SUSPENDED" } })).toBe(2);
    const absent = await call(correct as never, send("POST", "/api/attendance/corrections", { employeeId: "e-a1", date: "2025-05-06", status: "ABSENT", reason: "Suspended, not at work" }));
    expect(absent.status, JSON.stringify(absent.body)).toBe(201);
    const day = await call(viewCorrections as never, send("GET", "/api/attendance/corrections?employeeId=e-a1&date=2025-05-06"));
    expect(day.body.suspension).toEqual({ caseNo: "DC-1" });
    // A day outside the suspension can still be corrected to present.
    expect((await call(correct as never, send("POST", "/api/attendance/corrections", { employeeId: "e-a1", date: "2025-05-08", checkIn: "09:00", checkOut: "18:00", reason: "Machine was offline all day" }))).status).toBe(201);

    as(EMP);
    const asked = await call(regularize as never, send("POST", "/api/attendance/regularize", { date: "2025-05-05", checkIn: "09:00", checkOut: "18:00", reason: "Forgot to punch" }));
    expect(asked.status).toBe(409);
    expect(asked.body.error).toMatch(/suspension/);

    // A request filed before the suspension was decided cannot be approved, only rejected.
    const filed = await db.regularizationRequest.create({ data: { employeeId: "e-a1", date: d("2025-05-07"), checkInAt: ist("2025-05-07", "09:00"), checkOutAt: ist("2025-05-07", "18:00"), reason: "Forgot to punch" } });
    as(HR);
    const approve = await call(reviewRegularization as never, send("PATCH", "/api/attendance/regularize", { id: filed.id, revision: 1, status: "APPROVED" }));
    expect(approve.status).toBe(409);
    expect(approve.body.error).toMatch(/suspension/);
    expect((await call(reviewRegularization as never, send("PATCH", "/api/attendance/regularize", { id: filed.id, revision: 1, status: "REJECTED", note: "Suspended" }))).status).toBe(200);

    // A worked status on a suspension day (e.g. written before the case was decided) blocks the lock.
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-05-07"), shiftTypeId: general, checkInAt: ist("2025-05-07", "09:00"), checkOutAt: ist("2025-05-07", "18:00"), workedMinutes: 480, status: "PRESENT" } });
    const exceptions = await collectExceptions(db, "c", "2025-05", null);
    expect(exceptions.counts.SUSPENSION).toBe(1);
    expect(exceptions.items.filter((i) => i.kind === "SUSPENSION").map((i) => i.date)).toEqual(["2025-05-07"]);
    expect((await collectExceptions(db, "c", "2025-05", "plant-b")).counts.SUSPENSION).toBe(0);
  });

  it("keeps a pre-approved overtime request when a regularization is approved (L1)", async () => {
    await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-a1", date: d("2025-07-08"), plannedMinutes: 60, actualMinutes: 0, status: "APPROVED", approvedById: "e-hr", approvedAt: new Date(), reason: "Planned" } });
    const filed = await db.regularizationRequest.create({ data: { employeeId: "e-a1", date: d("2025-07-08"), checkInAt: ist("2025-07-08", "09:00"), checkOutAt: ist("2025-07-08", "20:00"), reason: "Badge reader down" } });
    as(HR);
    const approved = await call(reviewRegularization as never, send("PATCH", "/api/attendance/regularize", { id: filed.id, revision: 1, status: "APPROVED" }));
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.record.otMinutes).toBe(120);
    const ot = await db.overtimeLog.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e-a1", date: d("2025-07-08") } } });
    // Filled in up to the approved 60 minutes; the approval is kept, not reset to an auto entry.
    expect(ot).toMatchObject({ status: "APPROVED", plannedMinutes: 60, actualMinutes: 60, approvedById: "e-hr" });
  });

  it("limits plant-restricted reviewers to their plants on lists and id lookups", async () => {
    const day = d("2025-08-05");
    for (const employeeId of ["e-a1", "e-b1"]) {
      await db.attendanceRecord.create({ data: { companyId: "c", employeeId, date: day, shiftTypeId: general, checkInAt: ist("2025-08-05", "09:30"), checkOutAt: ist("2025-08-05", "19:00"), workedMinutes: 510, otMinutes: 30, lateMinutes: 30, status: "LATE" } });
    }
    const [otA] = await Promise.all(["e-a1", "e-b1"].map((employeeId) => db.overtimeLog.create({ data: { companyId: "c", employeeId, date: day, actualMinutes: 30, status: "AUTO_DRAFT" } })));
    const [regA] = await Promise.all(["e-a1", "e-b1"].map((employeeId) => db.regularizationRequest.create({ data: { employeeId, date: d("2025-08-06"), checkInAt: ist("2025-08-06", "09:00"), checkOutAt: ist("2025-08-06", "18:00"), reason: "Forgot" } })));
    const [lateA] = await Promise.all(["e-a1", "e-b1"].map((employeeId) => db.lateAdjustment.create({ data: { employeeId, date: day, requestedMinutes: 20, reason: "Bus late" } })));
    const [extA] = await Promise.all(["e-a1", "e-b1"].map((employeeId) => db.hourExtensionRequest.create({ data: { companyId: "c", employeeId, date: day, sessionEnd: ist("2025-08-05", "18:00"), requestedAt: ist("2025-08-05", "19:00"), requestedMinutes: 60, reason: "Extra" } })));
    await Promise.all(["e-a1", "e-b1"].map((employeeId) => db.gatePass.create({ data: { employeeId, date: day, kind: "Official", destination: "Bank", reason: "Errand", expectedAt: ist("2025-08-05", "15:00"), status: "PENDING" } })));
    const ids = (rows: { employeeId?: string; attendance?: { employeeId: string } }[]) => [...new Set(rows.map((r) => r.employeeId ?? r.attendance?.employeeId))].sort();

    as(HR_B);
    expect(ids((await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08"))).body.logs)).toEqual(["e-b1"]);
    expect((await approveOt(otA.id)).status).toBe(404);
    expect(ids((await call(listRegularizations as never, send("GET", "/api/attendance/regularize"))).body.requests)).toEqual(["e-b1"]);
    expect((await call(reviewRegularization as never, send("PATCH", "/api/attendance/regularize", { id: regA.id, revision: 1, status: "REJECTED" }))).status).toBe(404);
    expect(ids((await call(listLate as never, send("GET", "/api/attendance/late-adjustments?month=2025-08"))).body.requests)).toEqual(["e-b1"]);
    expect((await call(reviewLate as never, send("PATCH", "/api/attendance/late-adjustments", { id: lateA.id, approvedMinutes: 0, note: "Not approved" }))).status).toBe(404);
    expect(ids((await call(listExtensions as never, send("GET", "/api/attendance/hour-extension?month=2025-08"))).body.rows)).toEqual(["e-b1"]);
    expect((await call(hourExtension as never, send("POST", "/api/attendance/hour-extension", { action: "review", id: extA.id, approve: false }))).status).toBe(404);
    const passes = (await call(field as never, send("GET", "/api/field?month=2025-08"))).body.passes as { employee: { employeeCode: string } }[];
    expect(passes.map((p) => p.employee.employeeCode)).toEqual(["E-B1"]);
    const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    expect((await call(shifts as never, send("POST", "/api/shifts", { action: "assign", employeeId: "e-a1", shiftTypeId: night, startDate: future }))).status).toBe(404);
    expect((await call(shifts as never, send("POST", "/api/shifts", { action: "assign", employeeId: "e-b1", shiftTypeId: night, startDate: future }))).status).toBe(201);

    // The lock page of another plant is not shown either; their own plant is.
    expect((await call(lockView as never, send("GET", "/api/attendance/lock?month=2025-08&locationId=plant-a"))).status).toBe(403);
    expect((await call(lockView as never, send("GET", "/api/attendance/lock?month=2025-08&locationId=plant-b"))).status).toBe(200);

    // An unrestricted HR user still sees and decides both plants.
    as(HR);
    expect(ids((await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08"))).body.logs)).toEqual(["e-a1", "e-b1"]);
    expect((await call(reviewLate as never, send("PATCH", "/api/attendance/late-adjustments", { id: lateA.id, approvedMinutes: 0, note: "Not approved" }))).status).toBe(200);
  });

  it("paginates the pending overtime queue (50 by default)", async () => {
    await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-b1", date: d("2025-08-07"), actualMinutes: 45, status: "PENDING" } });
    as(HR);
    const all = await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08"));
    expect(all.body.pendingMeta).toMatchObject({ page: 1, pageSize: 50, total: 3, totalPages: 1 });
    const first = await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08&pageSize=2"));
    expect(first.body.pending).toHaveLength(2);
    expect(first.body.pendingMeta).toMatchObject({ total: 3, totalPages: 2 });
    const second = await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08&pageSize=2&page=2"));
    expect(second.body.pending).toHaveLength(1);
    expect([...first.body.pending, ...second.body.pending].map((p: { id: string }) => p.id).sort()).toEqual(all.body.pending.map((p: { id: string }) => p.id).sort());
    expect((await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08&pageSize=0"))).status).toBe(400);
    // The reviewer's own overtime is never in their queue.
    await db.overtimeLog.create({ data: { companyId: "c", employeeId: "e-hr", date: d("2025-08-08"), actualMinutes: 45, status: "PENDING" } });
    expect((await call(listOvertime as never, send("GET", "/api/overtime?month=2025-08"))).body.pendingMeta.total).toBe(3);
  });
});
