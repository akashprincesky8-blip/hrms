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
 * Letter templates, previews and issued-letter visibility against a real
 * embedded PostgreSQL. Auth is mocked at the session boundary.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listTemplates, POST as createTemplate } from "../src/app/api/letters/templates/route";
import { GET as getTemplate, PATCH as patchTemplate, DELETE as deleteTemplate } from "../src/app/api/letters/templates/[id]/route";
import { POST as preview } from "../src/app/api/letters/templates/preview/route";
import { GET as listLetters, POST as issue } from "../src/app/api/letters/route";
import { GET as getLetter } from "../src/app/api/letters/[id]/route";
import { issueLetter, variablesFor } from "../src/lib/letters";
import { dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_P2: Who = { sub: "u-hr2", role: "HR", employeeId: "e-hr2" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const EMP2: Who = { sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

const create = (body: unknown) => createTemplate(send("POST", "/api/letters/templates", body), undefined);
const patch = (id: string, body: unknown) => patchTemplate(send("PATCH", `/api/letters/templates/${id}`, body), ctx(id));
const issueVia = (body: unknown) => issue(send("POST", "/api/letters", body), undefined);
const letterIds = async (query = "") => ((await (await listLetters(send("GET", `/api/letters${query}`), undefined)).json()).letters as { id: string }[]).map((l) => l.id);

let today: Date;

describe("letter templates and issued letters", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-letters-test-"));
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

    await db.company.createMany({ data: [{ id: "c", name: "Acme Forge", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [{ id: "p1", companyId: "c", name: "Plant One" }, { id: "p2", companyId: "c", name: "Plant Two" }] });
    await db.designation.create({ data: { id: "d1", companyId: "c", title: "Fitter" } });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hr2", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, extra: Record<string, unknown> = {}, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, ...extra });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-hr2", "u-hr2", { locationId: "p2" }), employee("e-mgr", "u-mgr"),
      employee("e-emp", "u-emp", { locationId: "p1", designationId: "d1", dateOfJoining: new Date("2021-06-01") }), employee("e-emp2", "u-emp2", { locationId: "p2" }),
    ] });
    // HR2 is limited to plant two.
    await db.userPlantAccess.create({ data: { userId: "u-hr2", locationId: "p2" } });
    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  }, 180_000);

  beforeEach(() => as(HR));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("documents the variables per kind", () => {
    const names = (kind: Parameters<typeof variablesFor>[0]) => variablesFor(kind).map((v) => v.name);
    expect(names("SHOW_CAUSE")).toEqual(expect.arrayContaining(["employeeName", "employeeCode", "designation", "department", "plant", "date", "refNo", "caseNo", "incidentDate", "allegation", "replyBy"]));
    expect(names("WARNING")).toEqual(expect.arrayContaining(["action", "actionFrom", "actionTo", "fineAmount", "appealBy"]));
    expect(names("OFFER")).toEqual(expect.arrayContaining(["joiningDate", "ctcAnnual"]));
    expect(new Set(names("OFFER")).size).toBe(names("OFFER").length);
  });

  it("only letters.manage may manage templates", async () => {
    for (const who of [MGR, EMP]) {
      as(who);
      expect((await listTemplates(send("GET", "/api/letters/templates"), undefined)).status).toBe(403);
      expect((await create({ kind: "OTHER", name: "x", subject: "x", body: "x" })).status).toBe(403);
      expect((await preview(send("POST", "/api/letters/templates/preview", { kind: "OTHER", body: "x" }), undefined)).status).toBe(403);
    }
  });

  it("creates, lists, edits with version bumps, and deletes or deactivates", async () => {
    let res = await create({ kind: "EXPERIENCE", name: "Standard", subject: "Experience certificate {{refNo}}", body: "This is to certify that {{employeeName}} ({{employeeCode}}) worked with {{companyName}} from {{joiningDate}} to {{lastWorkingDay}} as {{designation}}. {{typoVar}}" });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.template).toMatchObject({ kind: "EXPERIENCE", version: 1, isActive: true });
    expect(created.warnings).toEqual(["typoVar"]);
    expect((await create({ kind: "EXPERIENCE", name: "Standard", subject: "x", body: "y" })).status).toBe(409);
    expect((await create({ kind: "NOT_A_KIND", name: "x", subject: "x", body: "y" })).status).toBe(400);
    const id = created.template.id as string;

    const listed = await (await listTemplates(send("GET", "/api/letters/templates?kind=EXPERIENCE"), undefined)).json();
    expect(listed.templates.map((t: { id: string }) => t.id)).toEqual([id]);
    expect(listed.variables.SHOW_CAUSE.map((v: { name: string }) => v.name)).toContain("replyBy");
    expect(listed.defaults.SHOW_CAUSE.body).toContain("{{replyBy}}");

    // Editing the text of an active template bumps the version; renaming does not.
    res = await patch(id, { body: "This is to certify that {{employeeName}} ({{employeeCode}}) worked with {{companyName}} from {{joiningDate}} to {{lastWorkingDay}}." });
    expect((await res.json()).template).toMatchObject({ version: 2, unknownPlaceholders: [] });
    res = await patch(id, { name: "Standard v2" });
    expect((await res.json()).template.version).toBe(2);
    expect((await patch(id, { kind: "OTHER" })).status).toBe(400);
    expect((await patch(id, {})).status).toBe(400);
    // An inactive template's edits do not bump the version.
    await patch(id, { isActive: false });
    res = await patch(id, { subject: "Experience letter {{refNo}}" });
    expect((await res.json()).template).toMatchObject({ version: 2, isActive: false });
    await patch(id, { isActive: true });

    // Another tenant cannot see or edit it.
    as(OTHER);
    expect((await getTemplate(send("GET", `/api/letters/templates/${id}`), ctx(id))).status).toBe(404);
    expect((await patch(id, { name: "hijack" })).status).toBe(404);

    // Used templates are deactivated, unused ones deleted.
    as(HR);
    expect((await issueVia({ kind: "EXPERIENCE", templateId: id, employeeId: "e-emp", vars: { lastWorkingDay: "2026-11-30" } })).status).toBe(201);
    res = await deleteTemplate(send("DELETE", `/api/letters/templates/${id}`), ctx(id));
    expect(await res.json()).toEqual({ deleted: false, deactivated: true });
    expect((await shared.db.letterTemplate.findUniqueOrThrow({ where: { id } })).isActive).toBe(false);
    const unused = (await (await create({ kind: "OTHER", name: "Scratch", subject: "s", body: "b" })).json()).template.id as string;
    expect(await (await deleteTemplate(send("DELETE", `/api/letters/templates/${unused}`), ctx(unused))).json()).toEqual({ deleted: true, deactivated: false });
  });

  it("previews with sample values or a real employee, without issuing", async () => {
    const body = "Dear {{employeeName}} ({{designation}}, {{plant}}), joined {{joiningDate}}. Case {{caseNo}} reply by {{replyBy}}. {{mystery}}";
    let res = await preview(send("POST", "/api/letters/templates/preview", { kind: "SHOW_CAUSE", subject: "Notice {{refNo}}", body }), undefined);
    let out = await res.json();
    expect(out.subject).toBe("Notice SHOW_CAUSE/2026/0001");
    expect(out.body).toContain("Dear Asha Rao (Machine Operator, Plant 1)");
    expect(out.body).toContain("Case DC/2026/0001");
    expect(out.body).toMatch(/\. $/); // unknown placeholder renders empty (non-strict)
    expect(out.unknown).toEqual(["mystery"]);
    expect(out.missing).toEqual(expect.arrayContaining(["employeeName", "caseNo", "replyBy", "mystery"]));

    res = await preview(send("POST", "/api/letters/templates/preview", { kind: "SHOW_CAUSE", body, employeeId: "e-emp", vars: { caseNo: "DC/2026/0042" } }), undefined);
    out = await res.json();
    expect(out.body).toContain("Dear e-emp Person (Fitter, Plant One), joined 2021-06-01. Case DC/2026/0042");
    expect(out.missing).toEqual(["replyBy", "mystery"]);
    expect(await shared.db.issuedLetter.count({ where: { kind: "SHOW_CAUSE" } })).toBe(0);
    // HR limited to plant two cannot preview with a plant-one employee.
    as(HR_P2);
    expect((await preview(send("POST", "/api/letters/templates/preview", { kind: "SHOW_CAUSE", body, employeeId: "e-emp" }), undefined)).status).toBe(404);
  });

  it("issues free-standing letters with sequential refNo, strictly filled; disciplinary kinds only from a case", async () => {
    let res = await issueVia({ kind: "CONFIRMATION", employeeId: "e-emp", subject: "Confirmation {{refNo}}", body: "Dear {{firstName}}, you are confirmed from {{confirmedOn}}.", vars: { confirmedOn: "2026-12-01" } });
    expect(res.status).toBe(201);
    const first = (await res.json()).letter;
    expect(first.refNo).toBe(`CONFIRMATION/${today.getUTCFullYear()}/0001`);
    res = await issueVia({ kind: "CONFIRMATION", employeeId: "e-emp2", subject: "Confirmation {{refNo}}", body: "Dear {{firstName}}, from {{confirmedOn}}.", vars: { confirmedOn: "2026-12-01" } });
    expect((await res.json()).letter.refNo).toBe(`CONFIRMATION/${today.getUTCFullYear()}/0002`);
    const stored = await shared.db.issuedLetter.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.subject).toBe(`Confirmation ${first.refNo}`);
    expect(stored.body).toBe("Dear e-emp, you are confirmed from 2026-12-01.");
    expect(await shared.db.notification.count({ where: { userId: "u-emp", link: `/letters/${first.id}` } })).toBe(1);

    res = await issueVia({ kind: "CONFIRMATION", employeeId: "e-emp", subject: "x", body: "From {{confirmedOn}}" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/confirmedOn/);
    expect((await issueVia({ kind: "SHOW_CAUSE", employeeId: "e-emp", subject: "x", body: "y" })).status).toBe(400);
    expect((await issueVia({ kind: "CONFIRMATION", subject: "x", body: "y" })).status).toBe(400);
    as(EMP);
    expect((await issueVia({ kind: "CONFIRMATION", employeeId: "e-emp", subject: "x", body: "y" })).status).toBe(403);
  });

  it("scopes issued letters: own letters, plant access, and disciplinary letters only with disciplinary.view", async () => {
    const make = (employeeId: string, kind: string, entityType: string | null = null) => shared.db.$transaction((tx) => issueLetter(tx, {
      companyId: "c", kind, issuedById: "u-hr", subject: `${kind} {{refNo}}`, body: "Body text", vars: {}, employeeId, entityType, entityId: entityType ? "case-x" : null, issuedOn: today,
    }));
    const relieving = await make("e-emp", "RELIEVING");
    const otherPlant = await make("e-emp2", "RELIEVING");
    const disciplinary = await make("e-emp", "SHOW_CAUSE", "DisciplinaryCase");

    as(EMP);
    const mine = await letterIds();
    expect(mine).toEqual(expect.arrayContaining([relieving.id, disciplinary.id]));
    expect(mine).not.toContain(otherPlant.id);
    let res = await getLetter(send("GET", `/api/letters/${disciplinary.id}`), ctx(disciplinary.id));
    const own = await res.json();
    expect(own.letter.body).toBe("Body text");
    expect(own.letter.issuedBy).toBeUndefined();
    expect((await getLetter(send("GET", `/api/letters/${otherPlant.id}`), ctx(otherPlant.id))).status).toBe(404);
    as(EMP2);
    expect((await getLetter(send("GET", `/api/letters/${disciplinary.id}`), ctx(disciplinary.id))).status).toBe(404);

    as(HR);
    expect(await letterIds()).toEqual(expect.arrayContaining([relieving.id, otherPlant.id, disciplinary.id]));
    res = await getLetter(send("GET", `/api/letters/${relieving.id}`), ctx(relieving.id));
    expect((await res.json()).letter.issuedBy).toBeTruthy();
    // Plant-limited HR sees only plant two.
    as(HR_P2);
    const limited = await letterIds();
    expect(limited).toContain(otherPlant.id);
    expect(limited).not.toContain(relieving.id);
    expect(limited).not.toContain(disciplinary.id);

    // A manager granted letters.manage still does not see disciplinary letters.
    await shared.db.rolePermission.create({ data: { companyId: "c", role: "MANAGER", permission: "letters.manage", scope: "COMPANY" } });
    as(MGR);
    const managed = await letterIds();
    expect(managed).toEqual(expect.arrayContaining([relieving.id, otherPlant.id]));
    expect(managed).not.toContain(disciplinary.id);
    expect((await getLetter(send("GET", `/api/letters/${disciplinary.id}`), ctx(disciplinary.id))).status).toBe(404);
    await shared.db.rolePermission.deleteMany({ where: { role: "MANAGER", permission: "letters.manage" } });
    expect(await letterIds()).toEqual([]);
    as(OTHER);
    expect(await letterIds()).toEqual([]);
  });
});
