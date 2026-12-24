import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Integration coverage for the security-critical routes that had none:
 * the user-administration guards, the cron-secret reminder gate, office
 * device keys, audit access, Tally claim reconciliation, the shared
 * Postgres rate limiter, and the passkey punch policy end to end
 * (options endpoint, purpose isolation, PWA enforcement, terminal
 * exemption).
 *
 * Auth is mocked at the session boundary (role/employee/loginMethod come
 * from `shared`); everything downstream — scoping, transactions, hashing,
 * challenge rows — runs against a real embedded PostgreSQL with the
 * production migrations.
 */

const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "ADMIN" as string,
  sub: "u1" as string,
  employeeId: "e" as string | undefined,
  loginMethod: undefined as undefined | string,
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({
    sub: shared.sub,
    email: "admin@example.test",
    role: shared.role,
    companyId: "c",
    employeeId: shared.employeeId,
    name: "Test User",
    tokenVersion: 0,
    loginMethod: shared.loginMethod,
  }),
  getPunchSession: async () => ({ sub: shared.sub, loginMethod: shared.loginMethod ?? "password" }),
  signSession: async () => "test-token",
  TERMINAL_COOKIE: "nupurhrms_terminal",
  SESSION_COOKIE: "nupurhrms_session",
}));
vi.mock("@/lib/session-secret", () => ({ sessionSecret: () => "test-secret-that-is-at-least-32-characters" }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listUsers, PATCH as patchUser } from "../src/app/api/users/route";
import { POST as postReminders } from "../src/app/api/tasks/reminders/route";
import { GET as listDevices, POST as postDevice } from "../src/app/api/punch-devices/route";
import { GET as getAudit } from "../src/app/api/audit/route";
import { POST as postReconcile } from "../src/app/api/tally/reconcile/route";
import { GET as authenticationChallenge } from "../src/app/api/webauthn/authenticate/route";
import { GET as registrationChallenge, DELETE as deleteCredential } from "../src/app/api/webauthn/register/route";
import { GET as getBiometrics, POST as postBiometrics } from "../src/app/api/biometrics/route";
import { POST as postCheckIn } from "../src/app/api/attendance/check-in/route";
import { sharedRateLimit, releaseRateLimit } from "../src/lib/ratelimit-server";
import { ChallengePurpose, completeAuthentication } from "../src/lib/webauthn";

const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const jsonRequest = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

let pg: EmbeddedPostgres;
let dir: string;

beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  dir = await mkdtemp(join(tmpdir(), "hrms-security-test-"));
  pg = new EmbeddedPostgres({
    databaseDir: join(dir, "db"),
    user: "postgres",
    password: "test",
    port,
    persistent: true /* we delete the temp dir ourselves */,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  const client = pg.getPgClient();
  await client.connect();
  const migrations = join(process.cwd(), "prisma", "migrations");
  for (const name of (await readdir(migrations)).filter((n) => /^\d/.test(n)).sort()) {
    await client.query(await readFile(join(migrations, name, "migration.sql"), "utf8"));
  }
  await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt","modulesJson") VALUES ('c','Company','C',now(),'{}');
    INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('e','c','E1','Test','Employee','e@example.test','2020-01-01',now());
    INSERT INTO "User" (id,email,"passwordHash","companyId",role,"updatedAt") VALUES
      ('u1','admin1@example.test','x','c','ADMIN',now()),
      ('u2','admin2@example.test','x','c','ADMIN',now()),
      ('u3','worker@example.test','x','c','EMPLOYEE',now());`);
  await client.end();
  const require = createRequire(import.meta.url);
  const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as {
    PrismaClient: new (options: unknown) => PrismaClient;
  };
  shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
}, 120_000);

afterAll(async () => {
  await shared.db?.$disconnect();
  await pg?.stop();
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  shared.role = "ADMIN";
  shared.sub = "u1";
  shared.employeeId = "e";
  shared.loginMethod = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("shared Postgres rate limiter", () => {
  it("allows up to the fixed maximum inside one window and refunds on release", async () => {
    const key = `test:rl:${randomUUID()}`;
    const first = await sharedRateLimit(key, 2, 60_000);
    expect(first.allowed).toBe(true);
    expect((await sharedRateLimit(key, 2, 60_000)).allowed).toBe(true);
    const blocked = await sharedRateLimit(key, 2, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    // Release the exact window's reservation (the shared callers pass the
    // windowStart from the result they are releasing).
    await releaseRateLimit(key, first.windowStart);
    expect((await sharedRateLimit(key, 2, 60_000)).allowed).toBe(true);
    await shared.db.rateLimitBucket.deleteMany({ where: { key } });
  });

  it("does not consume the budget when asked to peek", async () => {
    const key = `test:peek:${randomUUID()}`;
    expect((await sharedRateLimit(key, 1, 60_000, { consume: false })).allowed).toBe(true);
    expect((await sharedRateLimit(key, 1, 60_000, { consume: false })).allowed).toBe(true);
    expect((await sharedRateLimit(key, 1, 60_000)).allowed).toBe(true);
    expect((await sharedRateLimit(key, 1, 60_000)).allowed).toBe(false);
    await shared.db.rateLimitBucket.deleteMany({ where: { key } });
  });

  it("starts a fresh budget once the window has passed", async () => {
    const key = `test:window:${randomUUID()}`;
    expect((await sharedRateLimit(key, 1, 40)).allowed).toBe(true);
    expect((await sharedRateLimit(key, 1, 40)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect((await sharedRateLimit(key, 1, 40)).allowed).toBe(true);
    await shared.db.rateLimitBucket.deleteMany({ where: { key } });
  });
});

describe("user administration guards", () => {
  it("requires ADMIN for listing and patching", async () => {
    shared.role = "EMPLOYEE";
    expect((await call(listUsers, new Request("http://localhost/api/users"))).status).toBe(403);
    expect((await call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u3", role: "MANAGER" }))).status).toBe(403);
  });

  it("lists this company's users with pagination", async () => {
    const res = await call(listUsers, new Request("http://localhost/api/users"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.users.map((u: { id: string }) => u.id)).toEqual(["u1", "u2", "u3"]);
    expect(body.pagination).toMatchObject({ total: 3 });
  });

  it("refuses to remove the caller's own administrator access", async () => {
    const res = await call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u1", role: "EMPLOYEE" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("your own administrator access") });
    const still = await shared.db.user.findUnique({ where: { id: "u1" } });
    expect(still?.role).toBe("ADMIN");
  });

  it("refuses to deactivate the last active administrator", async () => {
    // u1 (caller) and u2 are the only admins: demoting u2 is still fine…
    const ok = await call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u2", isActive: false }));
    expect(ok.status).toBe(200);
    // …but with only u1 left, any further admin deactivation is refused.
    const res = await call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u2", isActive: false }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("At least one active administrator") });
    await shared.db.user.update({ where: { id: "u2" }, data: { isActive: true, role: "ADMIN" } });
  });

  it("serializes concurrent removals so one active admin survives", async () => {
    try {
      shared.sub = "u1";
      const first = call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u2", isActive: false }));
      shared.sub = "u2";
      const second = call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u1", role: "EMPLOYEE" }));
      const results = await Promise.all([first, second]);
      expect(results.map(r => r.status).sort()).toEqual([200, 400]);
      expect(await shared.db.user.count({where:{companyId:"c",role:"ADMIN",isActive:true}})).toBe(1);
    } finally {
      await shared.db.user.updateMany({where:{id:{in:["u1","u2"]}},data:{isActive:true,role:"ADMIN"}});
    }
  });

  it("changes roles and writes an audit trail", async () => {
    const res = await call(patchUser, jsonRequest("http://localhost/api/users", "PATCH", { userId: "u3", role: "MANAGER" }));
    expect(res.status).toBe(200);
    expect((await shared.db.user.findUnique({ where: { id: "u3" } }))?.role).toBe("MANAGER");
    const audit = await shared.db.auditLog.findFirst({ where: { action: "USER_UPDATED", userId: "u1" } });
    expect(audit).not.toBeNull();
    await shared.db.user.update({ where: { id: "u3" }, data: { role: "EMPLOYEE" } });
  });
});

describe("scheduled task reminders (CRON_SECRET)", () => {
  const secret = "cron-secret-that-is-32-characters-min";
  beforeEach(() => vi.stubEnv("CRON_SECRET", secret));

  it("refuses requests without the exact bearer secret", async () => {
    expect((await call(postReminders, new Request("http://localhost/api/tasks/reminders", { method: "POST" }))).status).toBe(401);
    expect((await call(postReminders, new Request("http://localhost/api/tasks/reminders", { method: "POST", headers: { authorization: "Bearer short" } }))).status).toBe(401);
    expect((await call(postReminders, new Request("http://localhost/api/tasks/reminders", { method: "POST", headers: { authorization: "Bearer wrong-but-long-enough-secret" } }))).status).toBe(401);
  });

  it("notifies the assignee once and clears the reminder timestamp", async () => {
    const due = new Date();
    due.setDate(due.getDate() + 1);
    const task = await shared.db.hRTask.create({
      data: {
        companyId: "c",
        title: "Collect documents",
        assignedTo: "u3",
        createdBy: "u1",
        due,
        reminderAt: new Date(Date.now() - 60_000),
        priority: "HIGH",
      },
    });
    const headers = { authorization: `Bearer ${secret}` };
    const first = await call(postReminders, new Request("http://localhost/api/tasks/reminders", { method: "POST", headers }));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ sent: 1, companies: 1, failed: 0, skipped: 0 });
    const notification = await shared.db.notification.findFirst({ where: { userId: "u3", type: "TASK", link: "/tasks" } });
    expect(notification?.title).toContain("reminder");
    expect((await shared.db.hRTask.findUnique({ where: { id: task.id } }))?.reminderAt).toBeNull();

    const second = await call(postReminders, new Request("http://localhost/api/tasks/reminders", { method: "POST", headers }));
    expect(await second.json()).toEqual({ sent: 0, companies: 1, failed: 0, skipped: 0 });
    await shared.db.notification.deleteMany({ where: { userId: "u3" } });
    await shared.db.hRTask.delete({ where: { id: task.id } });
  });
});

describe("office device keys", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  let deviceId = "";

  it("creates a device, returns the key once, and stores only its hash", async () => {
    const res = await call(postDevice, jsonRequest("http://localhost/api/punch-devices", "POST", { action: "create", label: "Front desk", code: "front-desk" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.key).toBeTruthy();
    expect(body.code).toBe("front-desk");
    deviceId = body.id;
    const row = await shared.db.punchDevice.findUnique({ where: { id: deviceId } });
    expect(row?.keyHash).toBe(sha256(body.key));
    expect(row?.keyHash).not.toBe(body.key);
  });

  it("is readable by HR but not by regular employees", async () => {
    shared.role = "EMPLOYEE";
    expect((await call(listDevices, new Request("http://localhost/api/punch-devices"))).status).toBe(403);
    shared.role = "HR";
    const res = await call(listDevices, new Request("http://localhost/api/punch-devices"));
    expect(res.status).toBe(200);
    expect((await res.json()).rows.some((r: { id: string }) => r.id === deviceId)).toBe(true);
    shared.role = "ADMIN";
  });

  it("rotates the key and replaces the stored hash", async () => {
    const before = await shared.db.punchDevice.findUnique({ where: { id: deviceId } });
    const res = await call(postDevice, jsonRequest("http://localhost/api/punch-devices", "POST", { action: "rotate", id: deviceId }));
    expect(res.status).toBe(200);
    const { key } = await res.json();
    expect(key).not.toBe(before?.keyHash);
    const after = await shared.db.punchDevice.findUnique({ where: { id: deviceId } });
    expect(after?.keyHash).toBe(sha256(key));
  });

  it("refuses a duplicate device code", async () => {
    const res = await call(postDevice, jsonRequest("http://localhost/api/punch-devices", "POST", { action: "create", label: "Other", code: "front-desk" }));
    expect(res.status).toBe(409);
  });
});

describe("audit trail access", () => {
  it("is ADMIN-only and returns this company's rows", async () => {
    shared.role = "EMPLOYEE";
    expect((await call(getAudit, new Request("http://localhost/api/audit"))).status).toBe(403);
    shared.role = "ADMIN";
    const res = await call(getAudit, new Request("http://localhost/api/audit"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.logs)).toBe(true);
    // Every row this file has written belongs to company c.
    expect(body.logs.every((l: { companyId: string | null }) => l.companyId === "c")).toBe(true);
  });
});

describe("Tally claim reconciliation", () => {
  let claimId = "";
  let invoiceId = "";

  beforeAll(async () => {
    const client = await shared.db.client.create({ data: { companyId: "c", code: "CL1", name: "Client One" } });
    claimId = randomUUID();
    const invoice = await shared.db.invoice.create({
      data: {
        companyId: "c",
        clientId: client.id,
        number: "INV-RECON-1",
        date: new Date(),
        status: "ISSUED",
        subtotal: 100,
        total: 100,
        tallySyncClaimId: claimId,
        tallySyncClaimedAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    invoiceId = invoice.id;
  });

  it("rejects claims that are still in flight", async () => {
    await shared.db.invoice.update({ where: { id: invoiceId }, data: { tallySyncClaimedAt: new Date() } });
    const res = await call(postReconcile, jsonRequest("http://localhost/api/tally/reconcile", "POST", { claimId, invoiceIds: [invoiceId], outcome: "IMPORTED" }));
    expect(res.status).toBe(409);
    // Restore the stale claim for the success case below.
    await shared.db.invoice.update({ where: { id: invoiceId }, data: { tallySyncClaimedAt: new Date(Date.now() - 5 * 60_000) } });
  });

  it("rejects an unknown claim id", async () => {
    const res = await call(postReconcile, jsonRequest("http://localhost/api/tally/reconcile", "POST", { claimId: randomUUID(), invoiceIds: [invoiceId], outcome: "IMPORTED" }));
    expect(res.status).toBe(409);
  });

  it("requires ADMIN", async () => {
    shared.role = "EMPLOYEE";
    const res = await call(postReconcile, jsonRequest("http://localhost/api/tally/reconcile", "POST", { claimId, invoiceIds: [invoiceId], outcome: "IMPORTED" }));
    expect(res.status).toBe(403);
    shared.role = "ADMIN";
  });

  it("marks stale claimed invoices synced and audits the batch", async () => {
    const res = await call(postReconcile, jsonRequest("http://localhost/api/tally/reconcile", "POST", { claimId, invoiceIds: [invoiceId], outcome: "IMPORTED" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, reconciled: 1 });
    const invoice = await shared.db.invoice.findUnique({ where: { id: invoiceId } });
    expect(invoice?.tallySyncedAt).not.toBeNull();
    expect(invoice?.tallySyncClaimId).toBeNull();
    const audit = await shared.db.auditLog.findFirst({ where: { action: "TALLY_RECONCILED", userId: "u1" } });
    expect(audit).not.toBeNull();
    // A replay of the same claim now fails: the claim no longer matches.
    const replay = await call(postReconcile, jsonRequest("http://localhost/api/tally/reconcile", "POST", { claimId, invoiceIds: [invoiceId], outcome: "IMPORTED" }));
    expect(replay.status).toBe(409);
  });
});

describe("passkey punch policy", () => {
  const policy = { faceRequired: false, matchThreshold: 0.55, minimumQuality: 55, passkeyRequired: true, buddyPunch: false, supervisorIds: [] };

  beforeAll(async () => {
    await shared.db.companySettings.upsert({
      where: { companyId: "c" },
      create: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, biometricJson: policy },
      update: { biometricJson: policy },
    });
    // The account must own at least one passkey for the options endpoint to
    // mint an AUTHENTICATE challenge (it refuses accounts with none).
    await shared.db.webAuthnCredential.create({
      data: {
        companyId: "c",
        userId: "u1",
        credentialId: `cred-${randomUUID()}`,
        publicKey: Buffer.from("not-a-real-key-but-the-row-shape-matters"),
        label: "Test phone",
      },
    });
  });

  afterAll(async () => {
    await shared.db.companySettings.deleteMany({ where: { companyId: "c" } });
    await shared.db.attendanceRecord.deleteMany({ where: { employeeId: "e" } });
    await shared.db.webAuthnChallenge.deleteMany({ where: { userId: "u1" } });
    await shared.db.webAuthnCredential.deleteMany({ where: { userId: "u1" } });
  });

  it("mints an AUTHENTICATE challenge for a linked employee", async () => {
    const res = await call(authenticationChallenge, new Request("http://localhost/api/webauthn/authenticate"));
    expect(res.status).toBe(200);
    const { options } = await res.json();
    expect(options.challenge).toBeTruthy();
    const row = await shared.db.webAuthnChallenge.findFirst({ where: { userId: "u1", challenge: options.challenge } });
    expect(row?.purpose).toBe(ChallengePurpose.authenticate);
  });

  it("refuses an account without a linked employee", async () => {
    shared.employeeId = undefined;
    const res = await call(authenticationChallenge, new Request("http://localhost/api/webauthn/authenticate"));
    expect(res.status).toBe(400);
    shared.employeeId = "e";
  });

  it("never accepts a KIOSK_PUNCH challenge as an account authentication (or the reverse)", async () => {
    const assertionFor = (challenge: string) => {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", origin: "http://localhost", challenge })).toString("base64url");
      return {
        id: "cred",
        rawId: "cred",
        type: "public-key",
        clientExtensionResults: {},
        response: { clientDataJSON, authenticatorData: "AA", signature: "AA", userHandle: null },
      };
    };
    const kioskChallenge = `kiosk-${randomUUID()}`;
    await shared.db.webAuthnChallenge.create({
      data: { companyId: "c", userId: "u1", challenge: kioskChallenge, purpose: ChallengePurpose.kioskPunch, expiresAt: new Date(Date.now() + 60_000) },
    });
    // The account path (default purpose) must not see the kiosk's challenge…
    await expect(
      completeAuthentication({
        request: new Request("http://localhost/api/webauthn/authenticate"),
        userId: "u1",
        companyId: "c",
        response: assertionFor(kioskChallenge) as never,
      }),
    ).rejects.toThrow(/expired/i);
    // …and the kiosk purpose must not see an AUTHENTICATE challenge either.
    const accountChallenge = `account-${randomUUID()}`;
    await shared.db.webAuthnChallenge.create({
      data: { companyId: "c", userId: "u1", challenge: accountChallenge, purpose: ChallengePurpose.authenticate, expiresAt: new Date(Date.now() + 60_000) },
    });
    await expect(
      completeAuthentication({
        request: new Request("http://localhost/api/punch/passkey"),
        userId: "u1",
        companyId: "c",
        response: assertionFor(accountChallenge) as never,
        purpose: ChallengePurpose.kioskPunch,
      }),
    ).rejects.toThrow(/expired/i);
  });

  it("rejects a password-session punch while the policy demands a passkey", async () => {
    shared.loginMethod = undefined;
    const res = await call(postCheckIn, new Request("http://localhost/api/attendance/check-in", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("fingerprint") });
  });

  it("still lets a shared-terminal code session punch (its PIN is the second factor)", async () => {
    shared.loginMethod = "code";
    const res = await call(postCheckIn, new Request("http://localhost/api/attendance/check-in", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.record.status).toBe("PRESENT");
    shared.loginMethod = undefined;
  });
});

describe("biometrics and passkey registration RBAC", () => {
  it("returns the caller's own enrolment status", async () => {
    shared.role = "EMPLOYEE";
    const res = await call(getBiometrics, new Request("http://localhost/api/biometrics?self=1"));
    expect(res.status).toBe(200);
    expect((await res.json()).self).toBe(true);
  });

  it("refuses an employee revoking someone else's face", async () => {
    shared.role = "EMPLOYEE";
    const res = await call(postBiometrics, jsonRequest("http://localhost/api/biometrics", "POST", { action: "revoke", employeeId: "other" }));
    expect(res.status).toBe(403);
  });

  it("mints registration options for a linked employee and 404s unknown credentials", async () => {
    shared.role = "EMPLOYEE";
    const options = await call(registrationChallenge, new Request("http://localhost/api/webauthn/register"));
    expect(options.status).toBe(200);
    expect((await options.json()).options.challenge).toBeTruthy();
    const missing = await call(deleteCredential, new Request("http://localhost/api/webauthn/register?id=does-not-exist", { method: "DELETE" }));
    expect(missing.status).toBe(404);
  });
});
