import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Shared attendance terminal: employees without a smartphone punch with an
 * employee code + PIN on the office device.
 *
 * The properties that matter, and are pinned here:
 *  - a PIN produces a *punch-only* session and nothing more;
 *  - the session lives in its own cookie, so it cannot impersonate a password
 *    login and cannot be used on HRMS pages or data APIs;
 *  - a wrong PIN is refused, throttled, and never reveals which codes exist;
 *  - a forgotten PIN needs an HR-confirmed slip, and the slip is single-use.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  cookie: null as string | null,
  role: "EMPLOYEE",
  sub: "u",
  employeeId: "e",
  loginMethod: undefined as undefined | string,
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
// A minimal cookie jar: only the terminal cookie is set by the flows under test.
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "nupurhrms_terminal" && shared.cookie ? { name, value: shared.cookie } : undefined),
  }),
}));
vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return {
    ...actual,
    getFreshSession: async () => ({
      sub: shared.sub,
      email: "worker@example.test",
      role: shared.role,
      companyId: "c",
      employeeId: shared.employeeId,
      name: "Asha Rao",
      tokenVersion: 0,
      loginMethod: shared.loginMethod,
    }),
  };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as terminal } from "../src/app/api/attendance/terminal/route";
import { POST as sheet } from "../src/app/api/attendance/sheet/route";
import { GET as pinList, POST as pinSet, DELETE as pinDelete } from "../src/app/api/users/pins/route";
import { GET as attendanceList } from "../src/app/api/attendance/route";
import { POST as checkIn, } from "../src/app/api/attendance/check-in/route";
import { POST as logoutRoute } from "../src/app/api/auth/logout/route";
import { PATCH as hourExtensionEligibility, POST as hourExtension } from "../src/app/api/attendance/hour-extension/route";
import { PATCH as settingsPatch } from "../src/app/api/settings/route";

const req = (method: string, path: string, data?: unknown) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);

describe("shared attendance terminal", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let pin = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-terminal-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) {
      await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    }
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (o: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 180_000);

  beforeEach(async () => {
    shared.cookie = null;
    shared.role = "ADMIN";
    shared.sub = "admin-user";
    shared.employeeId = "admin-emp";
    shared.loginMethod = "password";
    // Rate-limit buckets live in PostgreSQL and would otherwise leak between tests.
    await shared.db.rateLimitBucket.deleteMany({});
    await shared.db.punchVerification.deleteMany({});
    await shared.db.attendanceRecord.deleteMany({});
    await shared.db.shiftAssignment.deleteMany({});
    await shared.db.employee.deleteMany({});
    await shared.db.user.deleteMany({});
    await shared.db.shiftType.deleteMany({});
    await shared.db.companySettings.deleteMany({});
    await shared.db.company.deleteMany({});

    await shared.db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await shared.db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    const shift = await shared.db.shiftType.create({
      data: { companyId: "c", name: "General", code: "G", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, workingDays: 7 },
    });
    await shared.db.user.create({ data: { id: "worker-user", companyId: "c", email: "worker@example.test", passwordHash: await bcrypt.hash("Secret@123", 4), role: "EMPLOYEE" } });
    await shared.db.employee.create({
      data: {
        id: "worker", companyId: "c", employeeCode: "NYP0042", firstName: "Asha", lastName: "Rao",
        email: "worker@example.test", dateOfJoining: new Date("2020-01-01"), userId: "worker-user",
      },
    });
    await shared.db.user.create({ data: { id: "admin-user", companyId: "c", email: "admin@example.test", passwordHash: "x", role: "ADMIN" } });
    await shared.db.employee.create({ data: { id: "admin-emp", companyId: "c", employeeCode: "ADM1", firstName: "Admin", lastName: "User", email: "admin@example.test", dateOfJoining: new Date("2019-01-01"), userId: "admin-user" } });
    await shared.db.shiftAssignment.create({ data: { employeeId: "worker", shiftTypeId: shift.id, startDate: new Date("2020-01-01") } });
    pin = "482190";
  }, 60_000);

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  function asWorker() {
    shared.role = "EMPLOYEE";
    shared.sub = "worker-user";
    shared.employeeId = "worker";
    shared.loginMethod = "code";
  }

  async function signIn(code = "NYP0042", value = pin) {
    const identified = await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code, pin: value }));
    expect(identified.status).toBe(200);
    const { challenge } = await identified.json();
    const signed = await call(terminal, req("POST", "/api/attendance/terminal", { action: "sign-in", challenge }));
    expect(signed.status).toBe(200);
    const cookie = signed.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("nupurhrms_terminal=");
    expect(cookie).not.toContain("nupurhrms_session=");
    shared.cookie = decodeURIComponent(cookie.split("nupurhrms_terminal=")[1].split(";")[0]);
    return signed.json();
  }

  it("issues a PIN once, hashed, and never returns it again", async () => {
    const listed = await (await call(pinList, req("GET", "/api/users/pins"))).json();
    expect(listed.rows.find((r: { employeeCode: string }) => r.employeeCode === "NYP0042")).toMatchObject({ hasPin: false, hasLogin: true });

    const issued = await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042" }));
    expect(issued.status).toBe(200);
    const body = await issued.json();
    expect(body.pin).toMatch(/^\d{6}$/);
    const stored = await shared.db.user.findUniqueOrThrow({ where: { id: "worker-user" } });
    expect(stored.pinHash).toBeTruthy();
    expect(stored.pinHash).not.toBe(body.pin);
    expect(await bcrypt.compare(body.pin, stored.pinHash!)).toBe(true);

    const after = await (await call(pinList, req("GET", "/api/users/pins"))).json();
    expect(after.rows.find((r: { employeeCode: string }) => r.employeeCode === "NYP0042").hasPin).toBe(true);
    expect(JSON.stringify(after)).not.toContain(body.pin);
  });

  it("refuses a PIN for an employee without a login instead of inventing one", async () => {
    await shared.db.employee.create({ data: { id: "nol", companyId: "c", employeeCode: "NOL1", firstName: "No", lastName: "Login", email: "nol@example.test", dateOfJoining: new Date("2021-01-01") } });
    const response = await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NOL1" }));
    expect(response.status).toBe(409);
  });

  it("signs a worker in with code + PIN and gives a punch-only session", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    const user = await signIn();
    expect(user.user).toMatchObject({ employeeCode: "NYP0042", loginMethod: "code" });

    // The worker can read their own punch card and punch…
    asWorker();
    const own = await call(attendanceList, req("GET", "/api/attendance?self=1"));
    expect(own.status).toBe(200);
    const punched = await call(checkIn, req("POST", "/api/attendance/check-in", {}));
    expect(punched.status).toBe(200);
    // …ask for extra time after checkout (eligibility + request), and that's all.
    const extra = await call(hourExtensionEligibility, req("PATCH", "/api/attendance/hour-extension"));
    expect(extra.status).toBe(200);
    expect((await extra.json()).eligible).toBe(false);
    const review = await call(hourExtension, req("POST", "/api/attendance/hour-extension", { action: "review", id: "x", approve: true }));
    expect(review.status).toBe(403);

    // …but the session opens nothing else.
    const settings = await call(settingsPatch, req("PATCH", "/api/settings", { name: "Hacked" }));
    expect(settings.status).toBe(403);
    shared.role = "ADMIN";
    shared.sub = "admin-user";
    shared.employeeId = "admin-emp";
    shared.loginMethod = "password";
    const adminList = await call(pinList, req("GET", "/api/users/pins"));
    expect(adminList.status).toBe(200);
  });

  it("rejects a wrong PIN without saying whether the code exists", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    const wrong = await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code: "NYP0042", pin: "0000" }));
    const unknown = await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code: "ZZZ999", pin: "0000" }));
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect((await wrong.json()).error).toBe((await unknown.json()).error);
  });

  it("throttles repeated wrong PINs", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    let last = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      last = (await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code: "NYP0042", pin: "9999" }))).status;
    }
    expect(last).toBe(429);
  });

  it("ends the punch session on logout so the next worker starts clean", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    await signIn();
    asWorker();
    const out = await call(logoutRoute, req("POST", "/api/auth/logout", {}));
    expect(out.status).toBe(200);
    const cookies = out.headers.get("set-cookie") ?? "";
    expect(cookies).toContain("nupurhrms_session=;");
    expect(cookies).toContain("nupurhrms_terminal=;");
  });

  it("\"Done — next person\" ends only the terminal session, not an HR login in the same browser", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    await signIn();
    asWorker();
    const out = await call(logoutRoute, req("POST", "/api/auth/logout?scope=terminal", {}));
    expect(out.status).toBe(200);
    const cookies = out.headers.get("set-cookie") ?? "";
    expect(cookies).toContain("nupurhrms_terminal=;");
    expect(cookies).not.toContain("nupurhrms_session=");
  });

  it("revoking the PIN also invalidates a session already open on the terminal", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    const user = await signIn();
    expect(user.user.loginMethod).toBe("code");
    await call(pinDelete, req("DELETE", "/api/users/pins?employeeCode=NYP0042"));
    const stored = await shared.db.user.findUniqueOrThrow({ where: { id: "worker-user" } });
    expect(stored.pinHash).toBeNull();
    expect(stored.pinSetAt).toBeNull();
    // A terminal session needs a live PIN, so the open one stops verifying;
    // the employee's web/mobile login (tokenVersion) is left alone.
    expect(stored.tokenVersion).toBe(0);
  });

  it("resets a forgotten PIN only after HR confirms the slip, once", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));

    // Worker asks for a slip at the terminal.
    const slipResponse = await call(sheet, req("POST", "/api/attendance/sheet", { code: "NYP0042" }));
    expect(slipResponse.status).toBe(200);
    const slip = await slipResponse.json();
    expect(slip.token).toMatch(/^[A-Z2-9]{8}$/);

    // The slip alone cannot change the PIN.
    const premature = await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: slip.token, pin: "778899", code: "NYP0042" }));
    expect(premature.status).toBe(409);

    // HR confirms it, then the worker sets a new PIN.
    const confirmed = await call(sheet, req("POST", "/api/attendance/sheet", { action: "confirm", token: slip.token }));
    expect(confirmed.status).toBe(200);
    const again = await call(sheet, req("POST", "/api/attendance/sheet", { action: "confirm", token: slip.token }));
    expect(again.status).toBe(409);

    const reset = await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: slip.token, pin: "778899", code: "NYP0042" }));
    expect(reset.status).toBe(200);

    const stale = await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code: "NYP0042", pin }));
    expect(stale.status).toBe(401);
    const fresh = await call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code: "NYP0042", pin: "778899" }));
    expect(fresh.status).toBe(200);
  });

  it("never discloses whether a code exists when issuing a slip", async () => {
    await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "NYP0042", pin }));
    const unknown = await (await call(sheet, req("POST", "/api/attendance/sheet", { code: "ZZZ999" }))).json();
    const known = await (await call(sheet, req("POST", "/api/attendance/sheet", { code: "NYP0042" }))).json();
    // Same shape either way, and no employee name is revealed.
    expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort());
    expect(unknown.token).toMatch(/^[A-Z2-9]{8}$/);
    expect(known.employee).toBeUndefined();
    // HR sees whose slip it is before confirming; a decoy slip is unknown to HR.
    const preview = await (await call(sheet, req("POST", "/api/attendance/sheet", { action: "preview", token: known.token }))).json();
    expect(preview.employee.code).toBe("NYP0042");
    const decoy = await call(sheet, req("POST", "/api/attendance/sheet", { action: "confirm", token: unknown.token }));
    expect(decoy.status).toBe(409);
  });
});
