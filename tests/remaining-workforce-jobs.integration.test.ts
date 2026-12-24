import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Workforce L6 and G4 against a real embedded PostgreSQL (all migrations):
 *  - the legacy POST /api/tasks/reminders runs the `task-reminders` job, so
 *    suspended companies are skipped and the run is recorded;
 *  - the `forgotten-checkout` job flags check-ins no checkout can close any
 *    more, once per record, never touching the attendance row, skipping
 *    suspended companies, night shifts still in their grace, and dates
 *    with a pending regularization.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { getJob, runJob } from "../src/lib/jobs";
import { POST as postReminders } from "../src/app/api/tasks/reminders/route";
import { FORGOTTEN_CHECKOUT_ACTION } from "../src/lib/jobs/forgotten-checkout";

const SECRET = "test-cron-secret-0123456789abcdef";
const d = (value: string) => new Date(value);

describe("remaining workforce jobs (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-remaining-jobs-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    const client = pg.getPgClient();
    await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c3", name: "Suspended", code: "C3", isSuspended: true }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [
      user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-e1", "EMPLOYEE"), user("u-e2", "EMPLOYEE"), user("u-e3", "EMPLOYEE"), user("u-e4", "EMPLOYEE"),
      user("u3-admin", "ADMIN", "c3"), user("u3-e", "EMPLOYEE", "c3"),
    ] });
    const employee = (id: string, userId: string | null, managerId: string | null = null, companyId = "c") =>
      ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), userId, managerId });
    await db.employee.create({ data: employee("e-mgr", "u-mgr") });
    await db.employee.createMany({ data: [
      employee("e1", "u-e1", "e-mgr"), employee("e2", "u-e2", "e-mgr"), employee("e3", "u-e3"), employee("e4", "u-e4", "e-mgr"),
      employee("e3x", "u3-e", null, "c3"),
    ] });
    await db.shiftType.createMany({ data: [
      { id: "s-day", companyId: "c", name: "General", code: "GEN", startTime: "09:00", endTime: "18:00" },
      { id: "s-night", companyId: "c", name: "Night", code: "NGT", startTime: "22:00", endTime: "06:00", isNightShift: true },
    ] });
  }, 180_000);

  beforeEach(() => vi.stubEnv("CRON_SECRET", SECRET));
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    await db?.$disconnect();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("L6: the legacy task reminder endpoint runs the scheduler job and skips suspended companies", async () => {
    const due = d("2030-01-01");
    await db.hRTask.createMany({ data: [
      { id: "t-c", companyId: "c", title: "Collect documents", assignedTo: "u-e1", createdBy: "u-hr", due, reminderAt: new Date(Date.now() - 60_000), priority: "HIGH" },
      { id: "t-c3", companyId: "c3", title: "Suspended tenant task", assignedTo: "u3-e", createdBy: "u3-admin", due, reminderAt: new Date(Date.now() - 60_000), priority: "HIGH" },
    ] });
    const call = (auth?: string) => postReminders(new Request("http://localhost/api/tasks/reminders", { method: "POST", headers: auth ? { authorization: auth } : {} }), undefined);
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong-but-long-enough-secret-value")).status).toBe(401);

    const first = await call(`Bearer ${SECRET}`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ sent: 1, companies: 1, failed: 0, skipped: 0 });
    expect(await db.notification.count({ where: { userId: "u-e1", type: "TASK" } })).toBe(1);
    expect(await db.notification.count({ where: { userId: "u3-e" } })).toBe(0);
    expect((await db.hRTask.findUniqueOrThrow({ where: { id: "t-c3" } })).reminderAt).not.toBeNull();
    // Recorded as a scheduler run for the active company only.
    expect((await db.scheduledJobRun.findMany({ where: { job: "task-reminders" } })).map((r) => [r.companyId, r.status, r.triggeredBy])).toEqual([["c", "SUCCESS", "CRON"]]);

    const second = await call(`Bearer ${SECRET}`);
    expect(await second.json()).toMatchObject({ sent: 0 });
    expect(await db.notification.count({ where: { userId: "u-e1", type: "TASK" } })).toBe(1);
  });

  it("G4: forgotten-checkout is registered as a per-company job", () => {
    expect(getJob("forgotten-checkout")).toMatchObject({ perCompany: true, label: "Forgotten checkout reminders" });
  });

  it("G4: flags unclosable open check-ins once, notifies employee and manager or HR, and never changes the record", async () => {
    // 2026-03-10 11:30 in Asia/Kolkata (the default company timezone).
    const now = d("2026-03-10T06:00:00Z");
    const record = (id: string, employeeId: string, date: string, checkInAt: string, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeId, date: d(date), checkInAt: d(checkInAt), status: "PRESENT" as const, ...extra });
    await db.attendanceRecord.createMany({ data: [
      record("r-day", "e1", "2026-03-08", "2026-03-08T03:30:00Z", { shiftTypeId: "s-day" }),
      record("r-night", "e2", "2026-03-09", "2026-03-09T16:30:00Z", { shiftTypeId: "s-night" }),
      record("r-yday", "e3", "2026-03-09", "2026-03-09T03:30:00Z"),
      record("r-today", "e1", "2026-03-10", "2026-03-10T03:30:00Z", { shiftTypeId: "s-day" }),
      record("r-old", "e1", "2026-02-01", "2026-02-01T03:30:00Z", { shiftTypeId: "s-day" }),
      record("r-closed", "e2", "2026-03-08", "2026-03-08T03:30:00Z", { checkOutAt: d("2026-03-08T12:30:00Z"), workedMinutes: 540 }),
      record("r-reg", "e4", "2026-03-08", "2026-03-08T03:30:00Z", { shiftTypeId: "s-day" }),
      { id: "r-susp", companyId: "c3", employeeId: "e3x", date: d("2026-03-08"), checkInAt: d("2026-03-08T03:30:00Z"), status: "PRESENT" as const },
    ] });
    await db.regularizationRequest.create({ data: { employeeId: "e4", date: d("2026-03-08"), checkInAt: d("2026-03-08T03:30:00Z"), checkOutAt: d("2026-03-08T12:30:00Z"), reason: "Forgot to punch out" } });
    const before = await db.attendanceRecord.findMany({ orderBy: { id: "asc" } });
    await db.notification.deleteMany({});

    const first = await runJob("forgotten-checkout", { triggeredBy: "CRON", now });
    expect(first.companies).toBe(1); // the suspended company is not run
    expect(first.runs[0]).toMatchObject({ companyId: "c", status: "SUCCESS", result: { open: 4, closable: 1, regularizing: 1, flagged: 2 } });

    const audits = await db.auditLog.findMany({ where: { action: FORGOTTEN_CHECKOUT_ACTION }, orderBy: { entityId: "asc" } });
    expect(audits.map((a) => [a.companyId, a.entity, a.entityId])).toEqual([["c", "AttendanceRecord", "r-day"], ["c", "AttendanceRecord", "r-yday"]]);
    // Employee asked to regularize; e1's manager told; e3 has no manager, so HR and admin are.
    const notes = await db.notification.findMany({ orderBy: [{ userId: "asc" }] });
    expect(notes.map((n) => n.userId).sort()).toEqual(["u-admin", "u-e1", "u-e3", "u-hr", "u-mgr"]);
    const own = notes.find((n) => n.userId === "u-e1")!;
    expect(own.title).toContain("2026-03-08");
    expect(own.body).toContain("Submit a regularization for 2026-03-08");
    expect(own).toMatchObject({ type: "ATTENDANCE", link: "/attendance" });
    expect(notes.find((n) => n.userId === "u-mgr")!.title).toContain("E1");
    // The attendance rows are exactly as they were: no auto-checkout, no auto-absent.
    expect(await db.attendanceRecord.findMany({ orderBy: { id: "asc" } })).toEqual(before);

    // Idempotent: a second run (cron called again, or a manual run) sends nothing.
    const second = await runJob("forgotten-checkout", { triggeredBy: "MANUAL", companyId: "c", now });
    expect(second.runs[0].result).toMatchObject({ flagged: 0, notified: 0 });
    expect(await db.notification.count()).toBe(5);
    expect(await db.auditLog.count({ where: { action: FORGOTTEN_CHECKOUT_ACTION } })).toBe(2);

    // Once the night shift's checkout grace (shift end + 12 h = 18:00 local) has passed, it is flagged too.
    const later = await runJob("forgotten-checkout", { triggeredBy: "CRON", now: d("2026-03-10T13:00:00Z") });
    expect(later.runs[0].result).toMatchObject({ closable: 0, flagged: 1 });
    expect(await db.auditLog.count({ where: { action: FORGOTTEN_CHECKOUT_ACTION, entityId: "r-night" } })).toBe(1);
    expect(await db.notification.count({ where: { userId: "u-e2" } })).toBe(1);
    // The suspended tenant's open record was never looked at.
    expect(await db.auditLog.count({ where: { action: FORGOTTEN_CHECKOUT_ACTION, entityId: "r-susp" } })).toBe(0);
    expect(await db.attendanceRecord.findMany({ orderBy: { id: "asc" } })).toEqual(before);
  });
});
