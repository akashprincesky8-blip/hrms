import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "maker", companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET, PATCH, POST } from "../src/app/api/compliance/rules/route";
import { ruleFor } from "../src/lib/statutory-rules";

// Arbitrary test numbers, not statutory values.
const bonus = (minPercent: number) => ({ minPercent, maxPercent: 50, eligibilityWageCeiling: 1000, calculationCeiling: 500, useMinimumWageIfHigher: false });
const pt = { slabs: [{ from: 0, to: 100, amount: 0 }, { from: 100, to: null, amount: 9 }] };
const req = (method: string, body?: unknown, query = "") => new Request(`http://localhost/api/compliance/rules${query}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const as = (sub: string, role = "ADMIN", companyId = "c") => { shared.sub = sub; shared.role = role; shared.companyId = companyId; };
const call = async (handler: (r: Request, c: unknown) => Promise<Response>, r: Request) => { const res = await handler(r, undefined); return { status: res.status, body: await res.json() }; };
const create = (body: Record<string, unknown>) => call(POST, req("POST", { sourceRef: "Notification No. T-1 dated 2030-01-01", ...body }));
const act = (body: Record<string, unknown>) => call(PATCH, req("PATCH", body));

/** Create as `maker` (HR), review as `checker` (HR), publish as `admin`. */
async function publishRule(body: Record<string, unknown>) {
  as("maker", "HR");
  const made = await create(body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  as("checker", "HR");
  expect((await act({ action: "review", id: made.body.rule.id })).status).toBe(200);
  as("admin", "ADMIN");
  return act({ action: "publish", id: made.body.rule.id });
}

describe("statutory rule master (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-statutory-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()), ('other','Other','O',now())`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 120_000);

  beforeEach(() => as("maker", "HR"));

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("runs the maker-checker flow with audited transitions", async () => {
    const made = await create({ kind: "BONUS", effectiveFrom: "2030-04-01", payload: bonus(5) });
    expect(made.status).toBe(201);
    const id = made.body.rule.id;
    expect(made.body.rule).toMatchObject({ status: "DRAFT", version: 1, createdById: "maker" });
    // The author can neither review nor publish their own rule.
    expect((await act({ action: "review", id })).status).toBe(403);
    // Only the author edits a draft.
    const edit = { action: "edit", id, effectiveFrom: "2030-04-01", payload: bonus(6), sourceRef: "Notification No. T-2 dated 2030-02-01" };
    as("checker", "HR");
    expect((await act(edit)).status).toBe(403);
    as("maker", "HR");
    expect((await act({ ...edit, payload: { ...bonus(6), minPercent: 200 } })).status).toBe(400);
    expect((await act(edit)).status).toBe(200);
    // Publishing needs a reviewed rule and an administrator.
    as("admin", "ADMIN");
    expect((await act({ action: "publish", id })).body.error).toMatch(/Only a reviewed rule can be published/);
    as("checker", "HR");
    expect((await act({ action: "review", id })).status).toBe(200);
    expect((await act({ action: "publish", id })).status).toBe(403);
    expect((await act(edit)).status).toBe(409);
    as("maker", "ADMIN");
    expect((await act({ action: "publish", id })).body.error).toMatch(/someone other than its author/);
    as("admin", "ADMIN");
    const published = await act({ action: "publish", id });
    expect(published.status).toBe(200);
    expect(published.body.rule).toMatchObject({ status: "PUBLISHED", reviewedById: "checker", publishedById: "admin" });

    const audits = await shared.db.auditLog.findMany({ where: { entity: "StatutoryRule", entityId: id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => a.action)).toEqual(["STATUTORY_RULE_CREATED", "STATUTORY_RULE_UPDATED", "STATUTORY_RULE_REVIEWED", "STATUTORY_RULE_DENIED", "STATUTORY_RULE_PUBLISHED"]);
    expect(audits[1].metaJson).toMatchObject({ old: { payload: { minPercent: 5 } }, new: { payload: { minPercent: 6 } } });
    expect(audits[4].metaJson).toMatchObject({ old: { status: "REVIEWED" }, new: { status: "PUBLISHED" } });

    const on = await ruleFor(shared.db, { companyId: "c", kind: "BONUS", state: "MH", on: new Date("2031-01-01T00:00:00Z") });
    expect(on?.payload.minPercent).toBe(6);
    const list = await call(GET, req("GET", undefined, "?kind=BONUS&status=PUBLISHED"));
    expect(list.body.groups).toHaveLength(1);
    expect(list.body.groups[0].rules[0].id).toBe(id);
  });

  it("rejects invalid input and a missing source citation", async () => {
    expect((await create({ kind: "PT", effectiveFrom: "2030-01-01", payload: pt })).body.error).toMatch(/state-wise/);
    expect((await create({ kind: "PT", state: "MH", effectiveFrom: "2030-01-01", payload: pt, sourceRef: "" })).body.error).toMatch(/Source/);
    expect((await create({ kind: "PT", state: "MH", effectiveFrom: "2030-01-01", payload: { slabs: [{ from: 0, to: 100, amount: 0 }, { from: 50, to: null, amount: 1 }] } })).status).toBe(400);
    as("emp", "EMPLOYEE");
    expect((await create({ kind: "PT", state: "MH", effectiveFrom: "2030-01-01", payload: pt })).status).toBe(403);
  });

  it("enforces immutability of published rows in the database", async () => {
    const res = await publishRule({ kind: "PT", state: "GJ", effectiveFrom: "2030-01-01", payload: pt });
    expect(res.status).toBe(200);
    const id = res.body.rule.id;
    await expect(client.query(`UPDATE "StatutoryRule" SET "payloadJson"='{"slabs":[]}' WHERE id=$1`, [id])).rejects.toThrow(/immutable/);
    await expect(client.query(`UPDATE "StatutoryRule" SET "effectiveFrom"='2029-01-01' WHERE id=$1`, [id])).rejects.toThrow(/immutable/);
    await expect(client.query(`UPDATE "StatutoryRule" SET "sourceRef"='changed' WHERE id=$1`, [id])).rejects.toThrow(/immutable/);
    await expect(client.query(`UPDATE "StatutoryRule" SET status='DRAFT' WHERE id=$1`, [id])).rejects.toThrow(/immutable/);
    await expect(client.query(`DELETE FROM "StatutoryRule" WHERE id=$1`, [id])).rejects.toThrow(/cannot be deleted/);
    // Retiring is the one allowed change, and it is final.
    expect((await act({ action: "retire", id, reason: "Entered for the wrong state" })).status).toBe(200);
    await expect(client.query(`UPDATE "StatutoryRule" SET status='PUBLISHED' WHERE id=$1`, [id])).rejects.toThrow(/cannot be reopened/);
    await expect(client.query(`DELETE FROM "StatutoryRule" WHERE id=$1`, [id])).rejects.toThrow(/cannot be deleted/);
    const audit = await shared.db.auditLog.findFirst({ where: { entityId: id, action: "STATUTORY_RULE_RETIRED" } });
    expect(audit?.metaJson).toMatchObject({ reason: "Entered for the wrong state", old: { status: "PUBLISHED" }, new: { status: "RETIRED" } });
  });

  it("closes the previous version on publish and retires a fully superseded one", async () => {
    const first = await publishRule({ kind: "PT", state: "KA", effectiveFrom: "2030-01-01", payload: pt });
    expect(first.status).toBe(200);
    // A new version effective later closes the first the day before.
    as("maker", "HR");
    const draft = await act({ action: "new-version", id: first.body.rule.id, effectiveFrom: "2030-07-01", sourceRef: "Notification No. T-9 dated 2030-06-01" });
    expect(draft.body.rule).toMatchObject({ status: "DRAFT", version: 2, supersedesId: first.body.rule.id });
    as("checker", "HR"); await act({ action: "review", id: draft.body.rule.id });
    as("admin", "ADMIN");
    expect((await act({ action: "publish", id: draft.body.rule.id })).status).toBe(200);
    const closed = await shared.db.statutoryRule.findUniqueOrThrow({ where: { id: first.body.rule.id } });
    expect(closed.status).toBe("PUBLISHED");
    expect(closed.effectiveTo?.toISOString().slice(0, 10)).toBe("2030-06-30");
    expect((await ruleFor(shared.db, { companyId: "c", kind: "PT", state: "KA", on: new Date("2030-06-30T00:00:00Z") }))?.version).toBe(1);
    expect((await ruleFor(shared.db, { companyId: "c", kind: "PT", state: "KA", on: new Date("2030-07-01T00:00:00Z") }))?.version).toBe(2);

    // A correction effective the same day fully supersedes version 2.
    as("maker", "HR");
    const fix = await act({ action: "new-version", id: draft.body.rule.id });
    await act({ action: "edit", id: fix.body.rule.id, effectiveFrom: "2030-07-01", payload: { slabs: [{ from: 0, to: null, amount: 7 }] }, sourceRef: "Corrigendum No. T-9A dated 2030-06-15" });
    as("checker", "HR"); await act({ action: "review", id: fix.body.rule.id });
    as("admin", "ADMIN");
    expect((await act({ action: "publish", id: fix.body.rule.id })).status).toBe(200);
    expect((await shared.db.statutoryRule.findUniqueOrThrow({ where: { id: draft.body.rule.id } })).status).toBe("RETIRED");
    const now = await ruleFor(shared.db, { companyId: "c", kind: "PT", state: "KA", on: new Date("2031-01-01T00:00:00Z") });
    expect(now?.version).toBe(3);
    expect(now?.payload.slabs[0].amount).toBe(7);
    expect(await shared.db.auditLog.count({ where: { action: { in: ["STATUTORY_RULE_CLOSED", "STATUTORY_RULE_SUPERSEDED"] } } })).toBe(2);
  });

  it("refuses a publish that would overlap a published rule", async () => {
    expect((await publishRule({ kind: "GRATUITY", effectiveFrom: "2031-01-01", payload: { ceilingAmount: 100, daysPerYear: 1, divisor: 2, minimumServiceYears: 1 } })).status).toBe(200);
    const res = await publishRule({ kind: "GRATUITY", effectiveFrom: "2030-01-01", payload: { ceilingAmount: 200, daysPerYear: 1, divisor: 2, minimumServiceYears: 1 } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/overlap published version 1/);
    const left = await shared.db.statutoryRule.findMany({ where: { companyId: "c", kind: "GRATUITY" }, orderBy: { version: "asc" } });
    expect(left.map((r) => r.status)).toEqual(["PUBLISHED", "REVIEWED"]);
    // A central rule and a state rule may coexist; the state one wins for that state.
    expect((await publishRule({ kind: "GRATUITY", state: "TN", effectiveFrom: "2030-01-01", payload: { ceilingAmount: 300, daysPerYear: 1, divisor: 2, minimumServiceYears: 1 } })).status).toBe(200);
    expect((await ruleFor(shared.db, { companyId: "c", kind: "GRATUITY", state: "TN", on: new Date("2032-01-01T00:00:00Z") }))?.payload.ceilingAmount).toBe(300);
    expect((await ruleFor(shared.db, { companyId: "c", kind: "GRATUITY", state: "KL", on: new Date("2032-01-01T00:00:00Z") }))?.payload.ceilingAmount).toBe(100);
  });

  it("refuses a backdated publish or retirement inside a processed payroll month", async () => {
    await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('locked','c','2030-03','LOCKED',now()), ('done','c','2030-05','COMPLETED',now()), ('draft','c','2030-08','DRAFT',now())`);
    const res = await publishRule({ kind: "LWF", state: "MH", effectiveFrom: "2030-03-15", payload: { employeeAmount: 1, employerAmount: 2, frequency: "YEARLY", deductionMonths: [12], wageCeiling: null } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/2030-03 \(locked\), 2030-05 \(completed\)/);
    // Starting after the last processed month is fine; a DRAFT payroll does not block.
    const ok = await publishRule({ kind: "LWF", state: "MH", effectiveFrom: "2030-06-01", payload: { employeeAmount: 1, employerAmount: 2, frequency: "YEARLY", deductionMonths: [12], wageCeiling: null } });
    expect(ok.status).toBe(200);
    await client.query(`UPDATE "PayrollRun" SET status='COMPLETED' WHERE id='draft'`);
    const retire = await act({ action: "retire", id: ok.body.rule.id, reason: "Withdrawn by the state" });
    expect(retire.status).toBe(409);
    expect(retire.body.error).toMatch(/2030-08 \(completed\)/);
    // Ending it after the processed month is allowed and keeps it published.
    const end = await act({ action: "retire", id: ok.body.rule.id, reason: "Superseded from next year", lastDay: "2030-12-31" });
    expect(end.status).toBe(200);
    expect(end.body.rule).toMatchObject({ status: "PUBLISHED" });
    expect(end.body.rule.effectiveTo.slice(0, 10)).toBe("2030-12-31");
    as("hr", "HR");
    expect((await act({ action: "retire", id: ok.body.rule.id, reason: "Not allowed for HR" })).status).toBe(403);
  });

  it("isolates tenants", async () => {
    const mine = await create({ kind: "OT", effectiveFrom: "2030-01-01", payload: { rateMultiplier: 2, maxHoursPerDay: 1, maxHoursPerWeek: null, maxHoursPerQuarter: null } });
    expect(mine.status).toBe(201);
    as("intruder", "ADMIN", "other");
    expect((await act({ action: "review", id: mine.body.rule.id })).status).toBe(404);
    expect((await act({ action: "discard", id: mine.body.rule.id })).status).toBe(404);
    const theirs = await call(GET, req("GET"));
    expect(theirs.body.groups).toEqual([]);
    expect(await ruleFor(shared.db, { companyId: "other", kind: "BONUS", on: new Date("2031-01-01T00:00:00Z") })).toBeNull();
    // Their own rule does not collide with ours.
    const own = await create({ kind: "OT", effectiveFrom: "2030-01-01", payload: { rateMultiplier: 2, maxHoursPerDay: 1, maxHoursPerWeek: null, maxHoursPerQuarter: null } });
    expect(own.body.rule.version).toBe(1);
    as("maker", "HR");
    expect((await act({ action: "discard", id: mine.body.rule.id })).status).toBe(200);
    expect(await shared.db.statutoryRule.findUnique({ where: { id: mine.body.rule.id } })).toBeNull();
  });
});
