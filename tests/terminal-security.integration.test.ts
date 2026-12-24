import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Terminal PIN and plant-scope audit fixes against a real PostgreSQL:
 *  - M3: per (code, client) limit, a per-company failure budget, 6-digit new
 *    PINs (older 4-digit PINs still work, with a notice), and a terminal
 *    bound by company code or device key matches only that company;
 *  - L6 / L3: PIN-reset slips are hashed, exact-match, limited per code and
 *    capped per employee; a reset bumps the token version;
 *  - M1: plant-limited HR only sees and changes PINs and face enrolments of
 *    their plants.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "ADMIN",
  sub: "admin-user",
  employeeId: "admin-emp" as string | null,
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return {
    ...actual,
    getFreshSession: async () => ({
      sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c",
      employeeId: shared.employeeId ?? undefined, name: "User", tokenVersion: 0, loginMethod: "password",
    }),
  };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as terminal } from "../src/app/api/attendance/terminal/route";
import { POST as sheet } from "../src/app/api/attendance/sheet/route";
import { DELETE as pinDelete, GET as pinList, POST as pinSet } from "../src/app/api/users/pins/route";
import { GET as faceList, POST as faceAction } from "../src/app/api/biometrics/route";

const req = (method: string, path: string, data?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);
const identify = (code: string, pin: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  call(terminal, req("POST", "/api/attendance/terminal", { action: "identify", code, pin, ...extra }, headers));
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

describe("terminal PINs, slips and plant scope", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-terminal-security-"));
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

  /** A worker with a login and (optionally) a PIN hashed at low cost for speed. */
  async function worker(companyId: string, code: string, pin: string | null, locationId: string | null = null) {
    const id = `${companyId}-${code}`.toLowerCase();
    await shared.db.user.create({ data: { id: `${id}-user`, companyId, email: `${id}@example.test`, passwordHash: "x", role: "EMPLOYEE", pinHash: pin ? await bcrypt.hash(pin, 4) : null, pinSetAt: pin ? new Date() : null } });
    await shared.db.employee.create({ data: { id, companyId, employeeCode: code, firstName: "W", lastName: code, email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId: `${id}-user`, locationId } });
    return id;
  }

  beforeEach(async () => {
    shared.role = "ADMIN";
    shared.sub = "admin-user";
    shared.employeeId = "admin-emp";
    const db = shared.db;
    await db.rateLimitBucket.deleteMany({});
    await db.notification.deleteMany({});
    await db.auditLog.deleteMany({});
    await db.punchVerification.deleteMany({});
    await db.faceAttempt.deleteMany({});
    await db.faceTemplate.deleteMany({});
    await db.punchDevice.deleteMany({});
    await db.userPlantAccess.deleteMany({});
    await db.employee.deleteMany({});
    await db.user.deleteMany({});
    await db.location.deleteMany({});
    await db.companySettings.deleteMany({});
    await db.company.deleteMany({});
    for (const [id, code] of [["c", "C"], ["c2", "C2"]]) {
      await db.company.create({ data: { id, name: `Company ${code}`, code } });
      await db.companySettings.create({ data: { companyId: id, otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    }
    await db.location.create({ data: { id: "plant-a", companyId: "c", name: "Plant A" } });
    await db.location.create({ data: { id: "plant-b", companyId: "c", name: "Plant B" } });
    await db.user.create({ data: { id: "admin-user", companyId: "c", email: "admin@example.test", passwordHash: "x", role: "ADMIN" } });
    await db.employee.create({ data: { id: "admin-emp", companyId: "c", employeeCode: "ADM1", firstName: "Admin", lastName: "User", email: "admin@example.test", dateOfJoining: new Date("2019-01-01"), userId: "admin-user" } });
  }, 60_000);

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  it("issues only 6-8 digit PINs, while an older 4-digit PIN keeps working with a notice", async () => {
    await worker("c", "W1", null);
    expect((await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "W1", pin: "1234" }))).status).toBe(400);
    const generated = await (await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "W1" }))).json();
    expect(generated.pin).toMatch(/^\d{6}$/);
    const ok = await identify("W1", generated.pin);
    expect(ok.status).toBe(200);
    expect((await ok.json()).pinUpgrade).toBeUndefined();

    await worker("c", "W2", "4821");
    const legacy = await identify("W2", "4821");
    expect(legacy.status).toBe(200);
    const body = await legacy.json();
    expect(body.pinUpgrade).toBe(true);
    expect(body.notice).toContain("6-digit");
  });

  it("limits wrong PINs per code and client before the per-code limit", async () => {
    await worker("c", "W1", "482190");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await identify("W1", "000000")).status);
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
  });

  it("pauses a company's terminal after its failure budget, without touching other companies", async () => {
    for (let i = 0; i < 11; i++) await worker("c", `S${i}`, "482190");
    await worker("c2", "S0", "777111");
    await worker("c2", "T0", "777111");
    // A common PIN sprayed across many codes: 10 codes x 5 tries = 50 failures.
    for (let i = 0; i < 10; i++) for (let t = 0; t < 5; t++) expect((await identify(`S${i}`, "123456", { companyCode: "C" })).status).toBe(401);
    const paused = await identify("S10", "482190", { companyCode: "C" });
    expect(paused.status).toBe(429);
    expect((await paused.json()).error).toContain("paused");
    expect(await shared.db.auditLog.count({ where: { action: "TERMINAL_PIN_BURST", companyId: "c" } })).toBe(1);
    expect(await shared.db.notification.count({ where: { userId: "admin-user" } })).toBe(1);
    // Another company's workers still sign in.
    expect((await identify("T0", "777111")).status).toBe(200);
  });

  it("scopes the lookup to the terminal's company code or device key", async () => {
    await worker("c", "DUP", "555111");
    await worker("c2", "DUP", "555111");
    const claim = async (res: Response) => {
      const body = await res.json();
      const signed = await call(terminal, req("POST", "/api/attendance/terminal", { action: "sign-in", challenge: body.challenge }));
      return (await signed.json()).user.employeeId as string;
    };
    expect(await claim(await identify("DUP", "555111", { companyCode: "C2" }))).toBe("c2-dup");
    expect(await claim(await identify("DUP", "555111", { companyCode: "c" }))).toBe("c-dup");
    expect((await identify("DUP", "555111", { companyCode: "NOPE" })).status).toBe(401);
    const key = "pdev_terminal_c2_key_for_scope_test";
    await shared.db.punchDevice.create({ data: { companyId: "c2", label: "Gate", code: "G2", keyHash: sha(key), deviceType: "PIN_TERMINAL", createdBy: "admin-user" } });
    expect(await claim(await identify("DUP", "555111", {}, { "x-device-key": key }))).toBe("c2-dup");
    // Device key and company code that disagree match nobody.
    expect((await identify("DUP", "555111", { companyCode: "C" }, { "x-device-key": key })).status).toBe(401);
  });

  it("stores PIN-reset slips hashed, limits them per code, caps open slips and bumps the token version", async () => {
    const id = await worker("c", "W1", "482190");
    const issue = () => call(sheet, req("POST", "/api/attendance/sheet", { code: "W1" }));
    const first = await (await issue()).json();
    const row = await shared.db.punchVerification.findFirstOrThrow({ where: { purpose: "PIN_RESET" } });
    expect(row.tokenHash).toBe(`${sha(first.token)}:c`);
    expect(row.tokenHash).not.toContain(first.token);
    await issue();
    await issue();
    // Per code, whether or not it exists.
    expect((await issue()).status).toBe(429);
    expect((await call(sheet, req("POST", "/api/attendance/sheet", { code: "NOBODY" }))).status).toBe(200);
    // At most three open slips per employee, however many windows pass.
    await shared.db.rateLimitBucket.deleteMany({});
    const latest = await (await issue()).json();
    expect(await shared.db.punchVerification.count({ where: { purpose: "PIN_RESET", consumedAt: null, expiresAt: { gt: new Date() } } })).toBe(3);

    // HR confirms by exact token; the worker resets with code + token + a 6-digit PIN.
    const confirmed = await call(sheet, req("POST", "/api/attendance/sheet", { action: "confirm", token: latest.token }));
    expect(confirmed.status).toBe(200);
    expect((await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: latest.token, pin: "1234", code: "W1" }))).status).toBe(400);
    expect((await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: latest.token.slice(0, 6), pin: "246813", code: "W1" }))).status).toBe(409);
    expect((await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: latest.token, pin: "246813", code: "OTHER" }))).status).toBe(409);
    const before = (await shared.db.user.findUniqueOrThrow({ where: { id: `${id}-user` } })).tokenVersion;
    const reset = await call(sheet, req("POST", "/api/attendance/sheet", { action: "reset", token: latest.token, pin: "246813", code: "W1" }));
    expect(reset.status).toBe(200);
    const user = await shared.db.user.findUniqueOrThrow({ where: { id: `${id}-user` } });
    expect(user.tokenVersion).toBe(before + 1);
    expect(await bcrypt.compare("246813", user.pinHash!)).toBe(true);
  });

  it("limits plant-restricted HR to their plants for PINs", async () => {
    await worker("c", "PA", null, "plant-a");
    await worker("c", "PB", null, "plant-b");
    await shared.db.user.create({ data: { id: "hr-a", companyId: "c", email: "hr-a@example.test", passwordHash: "x", role: "HR" } });
    await shared.db.userPlantAccess.create({ data: { userId: "hr-a", locationId: "plant-a" } });
    shared.role = "HR";
    shared.sub = "hr-a";
    shared.employeeId = null;
    const list = await (await call(pinList, req("GET", "/api/users/pins"))).json();
    expect(list.rows.map((r: { employeeCode: string }) => r.employeeCode)).toEqual(["PA"]);
    expect((await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "PB" }))).status).toBe(404);
    expect((await call(pinSet, req("POST", "/api/users/pins", { employeeCode: "PA" }))).status).toBe(200);
    expect((await call(pinDelete, req("DELETE", "/api/users/pins?employeeCode=PB"))).status).toBe(404);
    expect((await call(pinDelete, req("DELETE", "/api/users/pins?employeeCode=PA"))).status).toBe(200);
  });

  it("limits plant-restricted HR to their plants for face enrolments", async () => {
    const pa = await worker("c", "PA", null, "plant-a");
    const pb = await worker("c", "PB", null, "plant-b");
    const vector = Array.from({ length: 128 }, (_, i) => Math.sin(i) / 10);
    for (const employeeId of [pa, pb]) {
      await shared.db.faceTemplate.create({ data: { companyId: "c", employeeId, templateId: `t-${employeeId}`, vector, samples: 3, quality: 90, enrolledBy: "admin-user" } });
      await shared.db.faceAttempt.create({ data: { companyId: "c", employeeId, templateId: `t-${employeeId}`, similarity: 0.2, distance: 0.8, quality: 80, outcome: "NO_MATCH" } });
    }
    await shared.db.user.create({ data: { id: "hr-a", companyId: "c", email: "hr-a@example.test", passwordHash: "x", role: "HR" } });
    await shared.db.userPlantAccess.create({ data: { userId: "hr-a", locationId: "plant-a" } });
    shared.role = "HR";
    shared.sub = "hr-a";
    shared.employeeId = null;
    const board = await (await call(faceList, req("GET", "/api/biometrics"))).json();
    expect(board.enrolments.map((e: { employeeCode: string }) => e.employeeCode)).toEqual(["PA"]);
    expect(board.failedLastWeek).toBe(1);
    expect((await call(faceAction, req("POST", "/api/biometrics", { action: "revoke", employeeId: pb }))).status).toBe(404);
    expect((await call(faceAction, req("POST", "/api/biometrics", { action: "revoke", employeeId: pa }))).status).toBe(200);
  });
});
