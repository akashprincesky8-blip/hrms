import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Notifications for requests and decisions, approver targeting (own manager
 * only), team-scoped dashboard figures, document types/expiry and
 * announcement audiences — against a real embedded PostgreSQL with the
 * production migrations. Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "EMPLOYEE" as string,
  sub: "u-emp" as string,
  employeeId: "e1" as string | undefined,
  name: "Asha Rao",
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: shared.name, tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as applyLeave } from "../src/app/api/leave/route";
import { PATCH as reviewLeave } from "../src/app/api/leave/requests/[id]/route";
import { POST as requestOt } from "../src/app/api/overtime/route";
import { PATCH as reviewOt } from "../src/app/api/overtime/[id]/route";
import { POST as finance } from "../src/app/api/finance/route";
import { GET as dashboard } from "../src/app/api/dashboard/route";
import { GET as listDocuments, POST as uploadDocument } from "../src/app/api/documents/route";
import { POST as postAnnouncement } from "../src/app/api/announcements/route";
import { notifyApprovers } from "../src/lib/audit";
import { approverUserIds } from "../src/lib/notify";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const call = <C,>(handler: (req: Request, ctx: C) => Promise<Response>, req: Request, ctx?: C) => handler(req, ctx as C);
const json = (url: string, method: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function as(who: "emp" | "emp2" | "mgr" | "mgr2" | "hr" | "admin") {
  const map = {
    emp: ["EMPLOYEE", "u-emp", "e1", "Asha Rao"],
    emp2: ["EMPLOYEE", "u-emp2", "e2", "Bilal Khan"],
    mgr: ["MANAGER", "u-mgr", "m1", "Meera Iyer"],
    mgr2: ["MANAGER", "u-mgr2", "m2", "Nikhil Joshi"],
    hr: ["HR", "u-hr", "h1", "Hema Shah"],
    admin: ["ADMIN", "u-admin", undefined, "Admin"],
  } as const;
  const [role, sub, employeeId, name] = map[who];
  Object.assign(shared, { role, sub, employeeId, name });
}

const notes = (where: Record<string, unknown>) =>
  shared.db.notification.findMany({ where, orderBy: { userId: "asc" }, select: { userId: true, title: true, body: true, type: true, link: true, pushedAt: true } });
const recipients = async (where: Record<string, unknown>) => (await notes(where)).map((n) => n.userId).sort();

let pg: EmbeddedPostgres;
let dir: string;

beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  dir = await mkdtemp(join(tmpdir(), "hrms-notify-test-"));
  pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const client = pg.getPgClient();
  await client.connect();
  const migrations = join(process.cwd(), "prisma", "migrations");
  for (const name of (await readdir(migrations)).filter((n) => /^\d/.test(n)).sort()) {
    await client.query(await readFile(join(migrations, name, "migration.sql"), "utf8"));
  }
  await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt","modulesJson") VALUES ('c','Company','C',now(),'{}');
    INSERT INTO "Department" (id,"companyId",name,code) VALUES ('d1','c','Production','PROD'),('d2','c','Stores','STR');
    INSERT INTO "User" (id,email,"passwordHash","companyId",role,"updatedAt","mustChangePassword") VALUES
      ('u-admin','admin@example.test','x','c','ADMIN',now(),false),
      ('u-hr','hr@example.test','x','c','HR',now(),false),
      ('u-mgr','mgr@example.test','x','c','MANAGER',now(),false),
      ('u-mgr2','mgr2@example.test','x','c','MANAGER',now(),false),
      ('u-emp','emp@example.test','x','c','EMPLOYEE',now(),false),
      ('u-emp2','emp2@example.test','x','c','EMPLOYEE',now(),false),
      ('u-off','off@example.test','x','c','HR',now(),false);
    UPDATE "User" SET "isActive"=false WHERE id='u-off';
    INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt","userId","departmentId") VALUES
      ('h1','c','H1','Hema','Shah','h1@example.test','2020-01-01',now(),'u-hr',NULL),
      ('m1','c','M1','Meera','Iyer','m1@example.test','2020-01-01',now(),'u-mgr','d1'),
      ('m2','c','M2','Nikhil','Joshi','m2@example.test','2020-01-01',now(),'u-mgr2','d2');
    INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt","userId","departmentId","managerId") VALUES
      ('e1','c','E1','Asha','Rao','e1@example.test','2020-01-01',now(),'u-emp','d1','m1'),
      ('e2','c','E2','Bilal','Khan','e2@example.test','2020-01-01',now(),'u-emp2','d2','m2');
    INSERT INTO "LeaveType" (id,"companyId",name,code,"annualQuota") VALUES ('lt','c','Annual Leave','AL',30);
    INSERT INTO "LeaveBalance" (id,"employeeId","leaveTypeId",year,entitled) VALUES ('lb1','e1','lt',2030,30),('lbm','m1','lt',2030,30),('lb2','e2','lt',2030,30);`);
  await client.end();
  const require = createRequire(import.meta.url);
  const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
  shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
}, 180_000);

afterAll(async () => {
  await shared.db?.$disconnect();
  await pg?.stop();
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => undefined);
}, 120_000);

beforeEach(async () => {
  as("emp");
  vi.unstubAllEnvs();
  await shared.db.notification.deleteMany({});
});

describe("approver targeting", () => {
  it("notifies ADMIN/HR plus only the employee's own manager", async () => {
    await notifyApprovers("c", { title: "Late-arrival escalation", link: "/reports", type: "ATTENDANCE", employeeId: "e1" });
    expect(await recipients({ title: "Late-arrival escalation" })).toEqual(["u-admin", "u-hr", "u-mgr"]);
  });

  it("falls back to ADMIN/HR only without an employee, and never notifies the requester", async () => {
    await notifyApprovers("c", { title: "Company alert" });
    expect(await recipients({ title: "Company alert" })).toEqual(["u-admin", "u-hr"]);
    // HR's own request: the other approvers, not HR themself (and not inactive users).
    expect((await approverUserIds(shared.db, "c", "h1")).sort()).toEqual(["u-admin"]);
    expect((await approverUserIds(shared.db, "c", "e1", { managers: false })).sort()).toEqual(["u-admin", "u-hr"]);
  });
});

describe("leave and overtime notifications", () => {
  it("alerts approvers on application and the employee on the decision", async () => {
    const res = await call(applyLeave, json("/api/leave", "POST", { leaveTypeId: "lt", startDate: "2030-01-07", endDate: "2030-01-08", reason: "Medical appointment" }));
    expect(res.status).toBe(201);
    const { request } = await res.json();
    const sent = await notes({ link: "/leave", type: "APPROVAL" });
    expect(sent.map((n) => n.userId).sort()).toEqual(["u-admin", "u-hr", "u-mgr"]);
    expect(sent[0].title).toBe("Asha Rao applied for Annual Leave");
    expect(sent[0].body).toBe("2030-01-07 to 2030-01-08 · 2 days");
    expect(JSON.stringify(sent)).not.toContain("Medical");

    // Another team's manager cannot decide it; the own manager can.
    as("mgr2");
    expect((await call(reviewLeave, json(`/api/leave/requests/${request.id}`, "PATCH", { status: "APPROVED" }), params(request.id))).status).toBe(404);
    as("mgr");
    expect((await call(reviewLeave, json(`/api/leave/requests/${request.id}`, "PATCH", { status: "REJECTED", note: "Peak week" }), params(request.id))).status).toBe(200);
    expect(await notes({ type: "LEAVE" })).toEqual([
      expect.objectContaining({ userId: "u-emp", title: "Your Annual Leave was rejected", body: "2030-01-07 to 2030-01-08 · Peak week", link: "/leave" }),
    ]);
  });

  it("does not notify anyone when an employee cancels their own request", async () => {
    const { request } = await (await call(applyLeave, json("/api/leave", "POST", { leaveTypeId: "lt", startDate: "2030-02-04", endDate: "2030-02-04", reason: "Family function" }))).json();
    await shared.db.notification.deleteMany({});
    expect((await call(reviewLeave, json(`/api/leave/requests/${request.id}`, "PATCH", { status: "CANCELLED" }), params(request.id))).status).toBe(200);
    expect(await shared.db.notification.count()).toBe(0);
  });

  it("alerts approvers of an overtime request and the employee of the decision", async () => {
    const res = await call(requestOt, json("/api/overtime", "POST", { date: "2030-03-05", plannedMinutes: 120, reason: "Line maintenance" }));
    expect(res.status).toBe(201);
    const { log } = await res.json();
    expect(await recipients({ link: "/overtime", type: "APPROVAL" })).toEqual(["u-admin", "u-hr", "u-mgr"]);
    as("mgr");
    expect((await call(reviewOt, json(`/api/overtime/${log.id}`, "PATCH", { status: "APPROVED" }), params(log.id))).status).toBe(200);
    expect(await notes({ userId: "u-emp", type: "ATTENDANCE" })).toEqual([
      expect.objectContaining({ title: "Your overtime for 2030-03-05 was pre-approved", link: "/overtime" }),
    ]);
  });
});

describe("finance notifications", () => {
  it("routes claims to HR/admins without amounts and tells the employee about review and payment", async () => {
    expect((await call(finance, json("/api/finance", "POST", { action: "expense", category: "Travel", reason: "Client visit taxi", amount: 4321, date: "2025-01-10" }))).status).toBe(200);
    const submitted = await notes({ type: "APPROVAL", link: "/finance" });
    expect(submitted.map((n) => n.userId).sort()).toEqual(["u-admin", "u-hr"]);
    expect(JSON.stringify(submitted)).not.toMatch(/4321|4,321/);
    const claim = await shared.db.expenseClaim.findFirstOrThrow({ where: { employeeId: "e1" } });

    as("hr");
    expect((await call(finance, json("/api/finance", "POST", { action: "review", type: "expense", id: claim.id, note: "Receipt checked", approve: true }))).status).toBe(200);
    as("admin");
    expect((await call(finance, json("/api/finance", "POST", { action: "pay", type: "expense", id: claim.id, reference: "NEFT-77" }))).status).toBe(200);
    expect((await notes({ userId: "u-emp", type: "PAYROLL" })).map((n) => n.title).sort()).toEqual(["Your expense claim was approved", "Your expense claim was paid"]);
  });
});

describe("dashboard scope", () => {
  it("gives managers their team's pending approvals and today figures", async () => {
    await shared.db.leaveRequest.deleteMany({});
    await shared.db.overtimeLog.deleteMany({});
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const later = addCalendarDays(today, 400);
    const leave = (employeeId: string, offset: number) => ({ employeeId, leaveTypeId: "lt", startDate: addCalendarDays(later, offset), endDate: addCalendarDays(later, offset), days: 1, reason: "Personal", status: "PENDING" as const });
    await shared.db.leaveRequest.createMany({ data: [leave("e1", 0), leave("e2", 1), leave("m1", 2)] });
    await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e2", date: later, status: "PENDING", plannedMinutes: 60 } });
    await shared.db.attendanceRecord.createMany({ data: ["e1", "e2", "m2"].map((employeeId) => ({ companyId: "c", employeeId, date: today, status: "PRESENT" as const })) });
    try {
      const read = async () => (await call(dashboard, new Request("http://localhost/api/dashboard"))).json();
      as("mgr");
      const manager = await read();
      // e1's leave only: e2 is another team's, m1's own is decided by someone else.
      expect(manager.pendingApprovals).toBe(1);
      expect(manager.today.presentToday).toBe(1);
      expect(manager.teamScope).toBe("team");
      expect(JSON.stringify(manager)).not.toMatch(/salary/i);

      as("emp");
      const employee = await read();
      expect(employee).toMatchObject({ pendingApprovals: 0, teamScope: "self", today: { presentToday: 1 } });

      as("hr");
      const hr = await read();
      expect(hr).toMatchObject({ pendingApprovals: 4, teamScope: "company", today: { presentToday: 3 } });
    } finally {
      await shared.db.attendanceRecord.deleteMany({ where: { date: today } });
      await shared.db.leaveRequest.deleteMany({});
      await shared.db.overtimeLog.deleteMany({});
    }
  });
});

describe("documents", () => {
  const pdf = () => new File([new TextEncoder().encode("%PDF-1.4\n%test\n")], "doc.pdf", { type: "application/pdf" });
  const upload = (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.set("file", pdf());
    return call(uploadDocument, new Request("http://localhost/api/documents", { method: "POST", body: form }));
  };

  it("stores the chosen type and flags expired and soon-expiring documents", async () => {
    vi.stubEnv("DOCUMENT_KEY_HEX", "ab".repeat(32));
    as("hr");
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    expect((await upload({ code: "E1", category: "PAN", type: "PASSPORT" })).status).toBe(400);
    expect((await upload({ code: "E1", category: "PAN", type: "ID_PROOF", expiry: iso(addCalendarDays(today, 10)) })).status).toBe(201);
    expect((await upload({ code: "E1", category: "Police verification", expiry: "2020-01-01" })).status).toBe(201);
    expect((await upload({ code: "E1", category: "Education", type: "CERTIFICATE", expiry: iso(addCalendarDays(today, 90)) })).status).toBe(201);

    const body = await (await call(listDocuments, new Request("http://localhost/api/documents"))).json();
    const byCategory = Object.fromEntries(body.rows.map((r: { category: string }) => [r.category, r]));
    expect(byCategory.PAN).toMatchObject({ type: "ID_PROOF", expiryStatus: "EXPIRING" });
    expect(byCategory["Police verification"]).toMatchObject({ type: "OTHER", expiryStatus: "EXPIRED" });
    expect(byCategory.Education).toMatchObject({ type: "CERTIFICATE", expiryStatus: null });
    expect(body).toMatchObject({ admin: true, expiring: 1, expired: 1 });
  });
});

describe("announcements", () => {
  it("refuses LOCATION audiences instead of publishing them unscoped", async () => {
    as("hr");
    const res = await call(postAnnouncement, json("/api/announcements", "POST", { title: "Gate closed", body: "Use gate 2", audience: "LOCATION" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Location-scoped/);
    expect(await shared.db.announcement.count({ where: { title: "Gate closed" } })).toBe(0);
  });

  it("notifies the audience in-app (already marked pushed), never the author", async () => {
    as("hr");
    expect((await call(postAnnouncement, json("/api/announcements", "POST", { title: "Diwali bonus", body: "Credited on Friday" }))).status).toBe(201);
    const all = await notes({ title: "Announcement: Diwali bonus" });
    expect(all.map((n) => n.userId).sort()).toEqual(["u-admin", "u-emp", "u-emp2", "u-mgr", "u-mgr2"]);
    expect(all.every((n) => n.pushedAt !== null && n.link === "/dashboard")).toBe(true);

    expect((await call(postAnnouncement, json("/api/announcements", "POST", { title: "Line 3 audit", body: "Tomorrow 10am", audience: "DEPARTMENT", departmentId: "d1" }))).status).toBe(201);
    expect(await recipients({ title: "Announcement: Line 3 audit" })).toEqual(["u-emp", "u-mgr"]);
  });
});
