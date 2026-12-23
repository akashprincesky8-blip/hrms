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
 * Expiry alerts against a real embedded PostgreSQL: collection from all four
 * sources, lead times from the company policy, once-per-window idempotency
 * (alertedAt and audit dedupe), plant scoping and the cron secret.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { collectExpiries, sendExpiryAlerts } from "../src/lib/expiry-alerts";
import { GET as listExpiries } from "../src/app/api/alerts/expiries/route";
import { POST as runAlerts } from "../src/app/api/alerts/expiries/run/route";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, headers: Record<string, string> = {}) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", ...headers } });
const iso = (date: Date) => date.toISOString().slice(0, 10);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR1: Who = { sub: "u-hr1", role: "HR", employeeId: "e-hr1" };
const W1: Who = { sub: "u-w1", role: "EMPLOYEE", employeeId: "e-w1" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

const SECRET = "test-cron-secret-0123456789abcdef";

describe("expiry alerts", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let today: Date;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-expiry-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;
    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const d = (n: number) => addCalendarDays(today, n);

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }, { id: "c3", name: "Suspended", code: "C3", isSuspended: true }] });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, alertPolicyJson: { documents: 15, certificates: 30, licences: 45, skills: "bad" } } });
    await db.location.createMany({ data: [{ id: "L1", companyId: "c", name: "Plant One" }, { id: "L2", companyId: "c", name: "Plant Two" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr1", "HR"), user("u-w1", "EMPLOYEE"), user("u-mgr", "MANAGER"), user("u2-admin", "ADMIN", "c2")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "L1" } });
    const employee = (id: string, userId: string | null, locationId: string | null, extra: Record<string, unknown> = {}) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId, ...extra });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin", "L1"), employee("e-hr1", "u-hr1", "L1"), employee("e-mgr", "u-mgr", "L1"), employee("e-w1", "u-w1", "L1"), employee("e-w2", null, "L2"), employee("e-out", null, "L1", { status: "EXITED" })] });

    const doc = async (key: string, employeeId: string, category: string, expiryDate: Date, extra: Record<string, unknown> = {}) => {
      ids[key] = (await db.document.create({ data: { employeeId, name: category, category, fileUrl: "/x", expiryDate, ...extra } })).id;
    };
    await doc("docDue", "e-w1", "Passport", d(10));
    await doc("docLater", "e-w1", "Visa", d(20)); // outside the 15-day document lead
    await doc("docExpired", "e-w2", "Medical", d(-3));
    await doc("docRejected", "e-w1", "Licence", d(5), { status: "REJECTED" });
    await doc("docOld", "e-w1", "Gate pass", d(4), { uploadedAt: new Date(Date.now() - 86400000) });
    await doc("docRenewed", "e-w1", "Gate pass", d(400));
    await doc("docExited", "e-out", "Passport", d(2));

    const program = await db.trainingProgram.create({ data: { companyId: "c", title: "Crane safety", validityMonths: 12 } });
    const skill = await db.skill.create({ data: { companyId: "c", name: "Crane" } });
    const loose = await db.skill.create({ data: { companyId: "c", name: "First aid" } });
    await db.trainingProgram.update({ where: { id: program.id }, data: { skillId: skill.id } });
    ids.certOld = (await db.trainingCertificate.create({ data: { companyId: "c", employeeId: "e-w1", programId: program.id, certifiedOn: d(-400), expiresOn: d(-35), issuedById: "u-admin", supersededAt: new Date() } })).id;
    ids.cert = (await db.trainingCertificate.create({ data: { companyId: "c", employeeId: "e-w1", programId: program.id, certifiedOn: d(-340), expiresOn: d(25), issuedById: "u-admin" } })).id;
    ids.certLater = (await db.trainingCertificate.create({ data: { companyId: "c", employeeId: "e-w2", programId: program.id, certifiedOn: d(-10), expiresOn: d(355), issuedById: "u-admin" } })).id;
    // Covered by the certificate above: no separate skill alert.
    await db.employeeSkill.create({ data: { employeeId: "e-w1", skillId: skill.id, level: 3, expiryAt: d(25) } });
    ids.skill = (await db.employeeSkill.create({ data: { employeeId: "e-w2", skillId: loose.id, level: 2, expiryAt: d(5) } })).id;

    const contractor = await db.contractor.create({ data: { companyId: "c", name: "Labour Co" } });
    const gone = await db.contractor.create({ data: { companyId: "c", name: "Old Co", isActive: false } });
    ids.licence = (await db.contractorLicence.create({ data: { companyId: "c", contractorId: contractor.id, kind: "CLRA", number: "L-1", locationId: "L1", validTo: d(40) } })).id;
    ids.licenceL2 = (await db.contractorLicence.create({ data: { companyId: "c", contractorId: contractor.id, kind: "CLRA", number: "L-2", locationId: "L2", validTo: d(-1) } })).id;
    await db.contractorLicence.create({ data: { companyId: "c", contractorId: gone.id, kind: "CLRA", number: "L-3", validTo: d(1) } });
  }, 180_000);

  beforeEach(() => { as(ADMIN); vi.stubEnv("CRON_SECRET", SECRET); });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("collects every kind with EXPIRED / DUE from the company lead times", async () => {
    const items = await collectExpiries(shared.db, "c", { on: today });
    const got = items.map((i) => [i.kind, i.id, i.status, i.leadDays]);
    expect(got).toEqual(expect.arrayContaining([
      ["DOCUMENT", ids.docDue, "DUE", 15],
      ["DOCUMENT", ids.docExpired, "EXPIRED", 15],
      ["CERTIFICATE", ids.cert, "DUE", 30],
      ["SKILL", ids.skill, "DUE", 30], // invalid "skills" value falls back to the default
      ["CONTRACTOR_LICENCE", ids.licence, "DUE", 45],
      ["CONTRACTOR_LICENCE", ids.licenceL2, "EXPIRED", 45],
    ]));
    expect(items).toHaveLength(6); // later, rejected, renewed, exited, superseded, covered skill, inactive contractor: out
    expect(items.find((i) => i.id === ids.cert)).toMatchObject({ title: "Crane safety", daysLeft: 25, employee: { id: "e-w1", name: "e-w1 Person" } });
    expect(items.find((i) => i.id === ids.licence)).toMatchObject({ title: "CLRA L-1", contractor: { name: "Labour Co" }, employee: null });
    // Another company with no policy: the built-in default lead time.
    expect(await collectExpiries(shared.db, "c2", { on: today })).toEqual([]);
  });

  it("scopes the list to the viewer's plants and needs alerts.view", async () => {
    const all = await (await listExpiries(send("GET", "/api/alerts/expiries"), undefined)).json();
    expect(all.items).toHaveLength(6);
    expect(all.summary).toMatchObject({ expired: 2, due: 4 });
    expect(all.policy).toMatchObject({ documents: 15, certificates: 30, licences: 45, skills: 30, default: 30 });
    as(HR1);
    const plant = await (await listExpiries(send("GET", "/api/alerts/expiries"), undefined)).json();
    expect(plant.items.map((i: { id: string }) => i.id).sort()).toEqual([ids.cert, ids.docDue, ids.licence].sort());
    expect(plant.items[0].employee?.userId).toBeUndefined();
    const filtered = await (await listExpiries(send("GET", "/api/alerts/expiries?kind=CONTRACTOR_LICENCE&locationId=L2"), undefined)).json();
    expect(filtered.items).toEqual([]);
    as(ADMIN);
    expect((await (await listExpiries(send("GET", "/api/alerts/expiries?status=EXPIRED"), undefined)).json()).items).toHaveLength(2);
    expect((await listExpiries(send("GET", "/api/alerts/expiries?kind=NOPE"), undefined)).status).toBe(400);
    as(W1);
    expect((await listExpiries(send("GET", "/api/alerts/expiries"), undefined)).status).toBe(403);
  });

  it("alerts once per item per window and again when it expires", async () => {
    const first = await sendExpiryAlerts(shared.db, "c", today);
    expect(first).toMatchObject({ items: 6, alerted: 6 });
    // ADMIN digest (all 6), HR1 digest (plant one: 3), employee w1 (passport + certificate).
    expect(await shared.db.notification.count({ where: { userId: "u-admin", type: "ALERT" } })).toBe(1);
    expect((await shared.db.notification.findFirstOrThrow({ where: { userId: "u-admin", type: "ALERT" } })).title).toBe("Expiry alerts: 2 expired, 4 due");
    expect((await shared.db.notification.findFirstOrThrow({ where: { userId: "u-hr1", type: "ALERT" } })).title).toBe("Expiry alerts: 3 due");
    expect(await shared.db.notification.count({ where: { userId: "u-w1", type: "ALERT" } })).toBe(2);
    expect(await shared.db.notification.count({ where: { userId: "u-mgr" } })).toBe(0); // no alerts.view
    expect(first.notifications).toBe(4);
    expect(iso((await shared.db.trainingCertificate.findUniqueOrThrow({ where: { id: ids.cert } })).alertedAt!)).toBe(iso(today));
    expect(iso((await shared.db.contractorLicence.findUniqueOrThrow({ where: { id: ids.licence } })).alertedAt!)).toBe(iso(today));
    expect(await shared.db.auditLog.count({ where: { companyId: "c", action: "EXPIRY_ALERT_SENT" } })).toBe(6);

    // Same day, next day: nothing new; concurrent runs do not double-send.
    const [again, parallel] = await Promise.all([sendExpiryAlerts(shared.db, "c", today), sendExpiryAlerts(shared.db, "c", today)]);
    expect([again.alerted, parallel.alerted, again.notifications + parallel.notifications]).toEqual([0, 0, 0]);
    expect((await sendExpiryAlerts(shared.db, "c", addCalendarDays(today, 1))).alerted).toBe(0);

    // The day after the passport expires it is alerted again, as EXPIRED; once.
    const afterPassport = addCalendarDays(today, 11);
    const expired = await sendExpiryAlerts(shared.db, "c", afterPassport);
    const keys = (await shared.db.auditLog.findMany({ where: { companyId: "c", action: "EXPIRY_ALERT_SENT", createdAt: { gte: new Date(Date.now() - 60_000) } }, select: { entityId: true, metaJson: true } }))
      .filter((a) => (a.metaJson as { on: string }).on === iso(afterPassport)).map((a) => [a.entityId, (a.metaJson as { status: string }).status]);
    expect(keys).toEqual(expect.arrayContaining([[ids.docDue, "EXPIRED"], [ids.skill, "EXPIRED"]]));
    expect(expired.alerted).toBe(keys.length);
    expect((await sendExpiryAlerts(shared.db, "c", afterPassport)).alerted).toBe(0);
  });

  it("re-opens the window when a licence or certificate is renewed", async () => {
    // Renewal moves validTo far out: no alert now, a fresh DUE alert near the new date.
    const renewed = addCalendarDays(today, 400);
    await shared.db.contractorLicence.update({ where: { id: ids.licence }, data: { validTo: renewed } });
    expect((await collectExpiries(shared.db, "c", { on: today, scope: { kinds: ["CONTRACTOR_LICENCE"] } })).map((i) => i.id)).not.toContain(ids.licence);
    const nearRenewal = addCalendarDays(renewed, -10);
    const run = await sendExpiryAlerts(shared.db, "c", nearRenewal);
    expect(run.alerted).toBeGreaterThan(0);
    expect(iso((await shared.db.contractorLicence.findUniqueOrThrow({ where: { id: ids.licence } })).alertedAt!)).toBe(iso(nearRenewal));
    expect((await sendExpiryAlerts(shared.db, "c", nearRenewal)).alerted).toBe(0);
  });

  it("runs from cron only with the bearer secret", async () => {
    expect((await runAlerts(send("POST", "/api/alerts/expiries/run"), undefined)).status).toBe(401);
    expect((await runAlerts(send("POST", "/api/alerts/expiries/run", { authorization: "Bearer wrong-secret-wrong-secret-wrong" }), undefined)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "short");
    expect((await runAlerts(send("POST", "/api/alerts/expiries/run", { authorization: "Bearer short" }), undefined)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", SECRET);
    const ok = await runAlerts(send("POST", "/api/alerts/expiries/run", { authorization: `Bearer ${SECRET}` }), undefined);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ companies: 2, failed: 0, alerted: 0 }); // already alerted today; suspended company skipped
  });
});
