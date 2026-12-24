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
 * A plant's minimum-wage industry and zone through the locations API, and the
 * suggestions built from the company's PUBLISHED MIN_WAGE rules, against a
 * real embedded Postgres. Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, employeeId: undefined, name: "Tester", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listLocations, POST as createLocation, PATCH as updateLocation } from "../src/app/api/locations/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const as = (role: string, sub: string, companyId = "c") => Object.assign(shared, { role, sub, companyId });

const row = (industry: string, zone: string, skillCategory: string) => ({ industry, zone, skillCategory, basicPerMonth: 12000, vdaPerMonth: 1000, basicPerDay: null, vdaPerDay: null });

describe("plant minimum-wage master", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-plant-wage-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`
      INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()),('c2','Other Co','C2',now());
      INSERT INTO "Location" (id,"companyId",name,code) VALUES ('L1','c','Plant A','PA');
      INSERT INTO "User" (id,email,"passwordHash",role,"companyId","updatedAt") VALUES
        ('u-admin','admin@example.test','x','ADMIN','c',now()),('u-hr','hr@example.test','x','HR','c',now()),
        ('u-emp','emp@example.test','x','EMPLOYEE','c',now()),('u-admin2','admin2@example.test','x','ADMIN','c2',now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });

    const base = { kind: "MIN_WAGE", state: "MH", sourceRef: "Notification MW-1 dated 2026-01-01", createdById: "u-admin" };
    await shared.db.statutoryRule.createMany({ data: [
      { ...base, companyId: "c", effectiveFrom: new Date("2026-01-01"), status: "PUBLISHED",
        payloadJson: { rates: [row("Engineering industry", "Zone I", "SKILLED"), row("Engineering industry", "Zone II", "UNSKILLED"), row("Shops and establishments", "zone i", "CLERICAL")] } },
      { ...base, companyId: "c", state: "KA", effectiveFrom: new Date("2026-01-01"), status: "DRAFT",
        payloadJson: { rates: [row("Draft industry", "Draft zone", "SKILLED")] } },
      { ...base, companyId: "c2", effectiveFrom: new Date("2026-01-01"), status: "PUBLISHED",
        payloadJson: { rates: [row("Other company industry", "Other zone", "SKILLED")] } },
    ] });
  }, 120_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("saves the industry and zone on create, trimmed, and returns them in the list", async () => {
    as("HR", "u-hr");
    const res = await call(createLocation, send("POST", "/api/locations", { name: "Plant B", minWageIndustry: "  Engineering industry ", minWageZone: " Zone I " }));
    expect(res.status).toBe(201);
    const { location } = await res.json();
    expect(location).toMatchObject({ minWageIndustry: "Engineering industry", minWageZone: "Zone I" });
    const list = await (await call(listLocations, send("GET", "/api/locations"))).json();
    expect(list.locations.find((l: { id: string }) => l.id === location.id)).toMatchObject({ minWageIndustry: "Engineering industry", minWageZone: "Zone I" });
    const audit = await shared.db.auditLog.findFirst({ where: { action: "LOCATION_CREATED", entityId: location.id } });
    expect(audit?.metaJson).toMatchObject({ minWageIndustry: "Engineering industry", minWageZone: "Zone I" });
  });

  it("updates and clears the fields on edit, with before/after in the audit; other edits keep them", async () => {
    as("ADMIN", "u-admin");
    const set = await call(updateLocation, send("PATCH", "/api/locations?id=L1", { minWageIndustry: "Engineering industry", minWageZone: "Zone II" }));
    expect(set.status).toBe(200);
    expect((await set.json()).location).toMatchObject({ minWageIndustry: "Engineering industry", minWageZone: "Zone II" });

    expect((await call(updateLocation, send("PATCH", "/api/locations?id=L1", { address: "MIDC" }))).status).toBe(200);
    expect(await shared.db.location.findUnique({ where: { id: "L1" }, select: { minWageIndustry: true, minWageZone: true } })).toEqual({ minWageIndustry: "Engineering industry", minWageZone: "Zone II" });

    const cleared = await call(updateLocation, send("PATCH", "/api/locations?id=L1", { minWageIndustry: null, minWageZone: "" }));
    expect(cleared.status).toBe(200);
    expect(await shared.db.location.findUnique({ where: { id: "L1" }, select: { minWageIndustry: true, minWageZone: true } })).toEqual({ minWageIndustry: null, minWageZone: null });

    const audits = await shared.db.auditLog.findMany({ where: { action: "LOCATION_UPDATED", entityId: "L1" }, orderBy: { createdAt: "asc" } });
    const first = audits[0].metaJson as { before: Record<string, unknown>; after: Record<string, unknown> };
    expect(first.before).toEqual({ minWageIndustry: null, minWageZone: null });
    expect(first.after).toEqual({ minWageIndustry: "Engineering industry", minWageZone: "Zone II" });
    const last = audits[audits.length - 1].metaJson as { before: Record<string, unknown>; after: Record<string, unknown> };
    expect(last.after).toEqual({ minWageIndustry: null, minWageZone: null });
  });

  it("rejects values that are too long with 400", async () => {
    as("ADMIN", "u-admin");
    expect((await call(updateLocation, send("PATCH", "/api/locations?id=L1", { minWageIndustry: "x".repeat(201) }))).status).toBe(400);
    expect((await call(updateLocation, send("PATCH", "/api/locations?id=L1", { minWageZone: "x".repeat(101) }))).status).toBe(400);
    expect((await call(createLocation, send("POST", "/api/locations", { name: "Plant Long", minWageZone: "z".repeat(101) }))).status).toBe(400);
    expect((await call(updateLocation, send("PATCH", "/api/locations?id=L1", { minWageIndustry: "x".repeat(200), minWageZone: "z".repeat(100) }))).status).toBe(200);
  });

  it("suggests industries and zones from this company's published MIN_WAGE rules only, to HR and admins", async () => {
    as("HR", "u-hr");
    const list = await (await call(listLocations, send("GET", "/api/locations"))).json();
    // Zones are de-duplicated case-insensitively; drafts and other companies are left out.
    expect(list.minWageOptions).toEqual({ industries: ["Engineering industry", "Shops and establishments"], zones: ["Zone I", "Zone II"] });

    as("ADMIN", "u-admin2", "c2");
    expect((await (await call(listLocations, send("GET", "/api/locations"))).json()).minWageOptions).toEqual({ industries: ["Other company industry"], zones: ["Other zone"] });

    as("EMPLOYEE", "u-emp");
    expect((await (await call(listLocations, send("GET", "/api/locations"))).json()).minWageOptions).toBeUndefined();
  });
});
