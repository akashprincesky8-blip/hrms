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
 * The TRACES Part A is an ordinary employee Document. Before its Form 16 is
 * RELEASED the employee must not list or download it through the general
 * documents API; HR keeps full access. Real embedded PostgreSQL.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", employeeId: "e-hr" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as readDocuments, POST as uploadDocument } from "../src/app/api/documents/route";
import { GET as getForm } from "../src/app/api/tax/form16/[id]/route";
import { assertOwnDocuments } from "../src/app/api/tax/_shared";
import { sendExpiryAlerts } from "../src/lib/expiry-alerts";

type Who = { sub: string; role: string; employeeId?: string };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = "c"; };

const PDF = "%PDF-1.4 traces part a for e-emp";
async function upload(fields: Record<string, string>, content = PDF) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new Blob([content]), "file.pdf");
  const req = new Request("http://localhost/api/documents", { method: "POST", body: form });
  req.headers.set("content-length", String((await req.clone().arrayBuffer()).byteLength));
  const res = await uploadDocument(req, undefined);
  return { status: res.status, body: await res.json() as { id?: string; error?: string } };
}
const listDocs = async () => (await readDocuments(new Request("http://localhost/api/documents"), undefined)).json() as Promise<{ rows: { id: string }[]; expired: number; expiring: number }>;
const download = (id: string) => readDocuments(new Request(`http://localhost/api/documents?id=${encodeURIComponent(id)}`), undefined);
const formDetail = (id: string) => getForm(new Request(`http://localhost/api/tax/form16/${id}`), { params: Promise.resolve({ id }) });

describe("Form 16 Part A is not visible before release", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-form16-vis-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-emp", "EMPLOYEE"), user("u-mgr", "MANAGER")] });
    const employee = (id: string, userId: string) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-emp", "u-emp"), employee("e-mgr", "u-mgr")] });
  }, 180_000);

  beforeEach(() => { vi.stubEnv("DOCUMENT_KEY_HEX", "ab".repeat(32)); as(HR); });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("hides Part A from the employee until release, then shows it; HR access is unchanged", async () => {
    // The employee's own ordinary document stays visible throughout.
    as(EMP);
    const own = await upload({ category: "PAN", type: "OTHER" }, "%PDF-1.4 pan card");
    expect(own.status).toBe(201);
    // The Part A label is reserved for HR.
    const reserved = await upload({ category: "Form 16 Part A old employer" });
    expect(reserved.status).toBe(400);
    expect(reserved.body.error).toMatch(/reserved/);

    // HR uploads the TRACES PDF for the employee, as the Form 16 page does (expired date to prove counts are filtered).
    as(HR);
    const partA = await upload({ category: "Form 16 Part A FY 2025-26", type: "CERTIFICATE", code: "E-EMP", expiry: "2020-01-01" });
    expect(partA.status).toBe(201);
    const partAId = partA.body.id!;

    // Uploaded but not yet attached: hidden by its reserved label.
    as(EMP);
    let mine = await listDocs();
    expect(mine.rows.map((r) => r.id)).toEqual([own.body.id]);
    expect(mine.expired).toBe(0);
    expect((await download(partAId)).status).toBe(404);
    expect(await (await download(own.body.id!)).text()).toBe("%PDF-1.4 pan card");

    // Attached to a DRAFT Form 16: hidden through Form16.partADocumentId.
    const form = await shared.db.form16.create({ data: { companyId: "c", employeeId: "e-emp", fy: "2025-26", partADocumentId: partAId, partAUploadedAt: new Date(), certificateNo: "ABC1234", status: "DRAFT" } });
    mine = await listDocs();
    expect(mine.rows.map((r) => r.id)).not.toContain(partAId);
    expect((await download(partAId)).status).toBe(404);
    expect((await formDetail(form.id)).status).toBe(404);
    expect(await shared.db.auditLog.count({ where: { action: "DOCUMENT_DOWNLOADED", entityId: partAId } })).toBe(0);

    // A manager (not HR) is also limited to self access.
    as(MGR);
    expect((await listDocs()).rows).toEqual([]);
    expect((await download(partAId)).status).toBe(404);

    // HR and admin still list and download it.
    for (const who of [HR, ADMIN]) {
      as(who);
      const all = await listDocs();
      expect(all.rows.map((r) => r.id)).toContain(partAId);
      expect(all.expired).toBe(1);
      const res = await download(partAId);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(PDF);
    }

    // Released: the employee now lists and downloads it.
    await shared.db.form16.update({ where: { id: form.id }, data: { status: "RELEASED", releasedAt: new Date(), releasedById: "u-admin" } });
    as(EMP);
    mine = await listDocs();
    expect(mine.rows.map((r) => r.id).sort()).toEqual([own.body.id, partAId].sort());
    expect(mine.expired).toBe(1);
    const res = await download(partAId);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PDF);
    const detail = await (await formDetail(form.id)).json();
    expect(detail.partA.url).toBe(`/api/documents?id=${partAId}`);
    expect(await shared.db.auditLog.count({ where: { action: "DOCUMENT_DOWNLOADED", entityId: partAId, userId: "u-emp" } })).toBe(1);

    // Withdrawn for correction: hidden again.
    await shared.db.form16.update({ where: { id: form.id }, data: { status: "WITHDRAWN" } });
    expect((await listDocs()).rows.map((r) => r.id)).toEqual([own.body.id]);
    expect((await download(partAId)).status).toBe(404);
  });

  it("uses the Form 16 link, not the label: a Part A uploaded under another category is hidden until release", async () => {
    as(HR);
    const doc = await upload({ category: "Tax certificate", type: "CERTIFICATE", code: "E-EMP" }, "%PDF-1.4 second certificate");
    expect(doc.status).toBe(201);
    const id = doc.body.id!;
    as(EMP);
    // Not yet linked and not labelled: an ordinary document.
    expect((await listDocs()).rows.map((r) => r.id)).toContain(id);

    const form = await shared.db.form16.create({ data: { companyId: "c", employeeId: "e-emp", fy: "2024-25", partADocumentId: id, partAUploadedAt: new Date(), certificateNo: "XYZ9876", status: "DRAFT" } });
    expect((await listDocs()).rows.map((r) => r.id)).not.toContain(id);
    expect((await download(id)).status).toBe(404);

    await shared.db.form16.update({ where: { id: form.id }, data: { status: "RELEASED", releasedAt: new Date() } });
    expect((await listDocs()).rows.map((r) => r.id)).toContain(id);
    expect(await (await download(id)).text()).toBe("%PDF-1.4 second certificate");
  });

  it("does not leak an unreleased Part A through tax proofs or expiry notices", async () => {
    as(HR);
    const doc = await upload({ category: "Form 16 Part A FY 2023-24", type: "CERTIFICATE", code: "E-EMP", expiry: "2020-01-01" }, "%PDF-1.4 third certificate");
    expect(doc.status).toBe(201);
    const id = doc.body.id!;
    const form = await shared.db.form16.create({ data: { companyId: "c", employeeId: "e-emp", fy: "2023-24", partADocumentId: id, partAUploadedAt: new Date(), certificateNo: "QRS5555", status: "DRAFT" } });

    // As a tax proof it reads as "not found", exactly like a foreign id.
    await expect(assertOwnDocuments(shared.db, "c", "e-emp", [id])).rejects.toThrow(/not found/);

    // The expiry run notifies HR, never the employee, about the hidden Part A.
    await sendExpiryAlerts(shared.db, "c", new Date("2026-01-15"));
    const empUser = await shared.db.notification.count({ where: { userId: "u-emp", body: { contains: "Form 16 Part A FY 2023-24" } } });
    expect(empUser).toBe(0);

    // Once released it is an ordinary own document again.
    await shared.db.form16.update({ where: { id: form.id }, data: { status: "RELEASED", releasedAt: new Date() } });
    await expect(assertOwnDocuments(shared.db, "c", "e-emp", [id])).resolves.toBeUndefined();
  });
});
