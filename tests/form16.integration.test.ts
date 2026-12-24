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
 * Form 16 against a real embedded PostgreSQL: Part B from payroll, Part A
 * only as an uploaded TRACES PDF, release through the FORM16_RELEASE approval,
 * employees see only their own released certificate.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { cancelApproval, decideApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/form16";
import { GET as listForms, POST as generateForms } from "../src/app/api/tax/form16/route";
import { GET as getForm, PATCH as actOnForm } from "../src/app/api/tax/form16/[id]/route";
import { fyOf } from "../src/lib/income-tax";
import { getCompanySettings } from "../src/lib/attendance";
import { dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const EMP2: Who = { sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: "c", employeeId: who.employeeId });

const list = async (query = "") => (await listForms(send("GET", `/api/tax/form16${query}`), undefined)).json();
const generate = (fy: string, employeeIds: string[]) => generateForms(send("POST", "/api/tax/form16", { action: "generate", fy, employeeIds }), undefined);
const detail = (id: string) => getForm(send("GET", `/api/tax/form16/${id}`), ctx(id));
const act = (id: string, body: unknown) => actOnForm(send("PATCH", `/api/tax/form16/${id}`, body), ctx(id));
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

describe("Form 16", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let lastFy: string;
  let thisFy: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-form16-test-"));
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

    await db.company.createMany({ data: [{ id: "c", name: "Company", legalName: "Company Private Limited", code: "C" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE")] });
    const employee = (id: string, userId: string) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, baseSalary: 50_000, panNumber: "abcde1234f" });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-emp", "u-emp"), employee("e-emp2", "u-emp2")] });

    const today = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c")).timezone);
    thisFy = fyOf(today.toISOString().slice(0, 7));
    const start = Number(thisFy.slice(0, 4)) - 1;
    lastFy = `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
    // Last year's payroll: April and July (Q1, Q2) approved, August still a draft.
    const months = [`${start}-04`, `${start}-07`, `${start}-08`];
    await db.payrollRun.createMany({ data: months.map((month, i) => ({ id: `run-${i}`, companyId: "c", month, status: i < 2 ? "LOCKED" as const : "DRAFT" as const })) });
    const slip = (runId: string, employeeId: string, tds: number) => ({
      payrollRunId: runId, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 50_000, totalDeductions: tds, netPay: 50_000 - tds,
      componentsJson: { lines: [{ code: "BASIC", type: "EARNING", amount: 50_000 }, { code: "TDS", type: "DEDUCTION", amount: tds }] },
    });
    await db.payslip.createMany({ data: ["run-0", "run-1", "run-2"].flatMap((run) => [slip(run, "e-emp", 1_000), slip(run, "e-emp2", 500)]) });
    const doc = (id: string, employeeId: string, mime: string) => ({ id, companyId: "c", employeeId, name: "Form 16 Part A", category: "Form 16 Part A", fileUrl: `/api/documents?id=${id}`, mime, encrypted: Buffer.from("x") });
    await db.document.createMany({ data: [doc("doc-pdf", "e-emp", "application/pdf"), doc("doc-png", "e-emp", "image/png"), doc("doc-other", "e-emp2", "application/pdf"), doc("doc-pdf2", "e-emp2", "application/pdf")] });
  }, 180_000);

  beforeEach(() => as(HR));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("prepares Part B from payroll only for an ended year and labels it as employer-prepared", async () => {
    expect((await generate(thisFy, ["e-emp"])).status).toBe(409);
    as(EMP);
    expect((await generate(lastFy, ["e-emp"])).status).toBe(403);
    as(HR);
    const listed = await list(`?fy=${lastFy}`);
    expect(listed.candidates.map((c: { id: string }) => c.id).sort()).toEqual(["e-emp", "e-emp2"]);
    expect(listed.candidates[0].pan).toBe("XXXXXX234F");

    const res = await generate(lastFy, ["e-emp", "e-nobody"]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ generated: 1, failed: 1 });
    const id = body.results.find((r: { ok: boolean }) => r.ok).id;
    const form = await shared.db.form16.findUniqueOrThrow({ where: { id } });
    expect(form.status).toBe("DRAFT");
    const partB = form.partBJson as unknown as { label: string; salary: { section17_1: number }; tdsDeducted: { quarters: { amount: number }[]; total: number }; regime: string; rulesSource: string; employer: { name: string; tan: null } };
    expect(partB.label).toMatch(/prepared by the employer from its payroll records/);
    expect(partB.label).toMatch(/not issued by TRACES/);
    // The DRAFT August run is not counted.
    expect(partB.salary.section17_1).toBe(100_000);
    expect(partB.tdsDeducted.quarters.map((q) => q.amount)).toEqual([1_000, 1_000, 0, 0]);
    expect(partB.tdsDeducted.total).toBe(2_000);
    expect(partB).toMatchObject({ regime: "NEW", rulesSource: "company payroll settings", employer: { name: "Company Private Limited", tan: null } });
  });

  it("never releases without the TRACES Part A, then releases through approval", async () => {
    const id = (await list(`?fy=${lastFy}`)).forms.find((f: { employee: { id: string } }) => f.employee.id === "e-emp").id;
    let res = await act(id, { action: "request-release" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/upload the TRACES Part A/);

    expect((await act(id, { action: "attach-part-a", documentId: "doc-png", certificateNo: "ABC1234" })).status).toBe(400);
    expect((await act(id, { action: "attach-part-a", documentId: "doc-other", certificateNo: "ABC1234" })).status).toBe(400);
    expect((await act(id, { action: "attach-part-a", documentId: "doc-pdf", certificateNo: "x" })).status).toBe(400);
    res = await act(id, { action: "attach-part-a", documentId: "doc-pdf", certificateNo: "abc1234" });
    expect(res.status).toBe(200);
    expect((await res.json()).form16).toMatchObject({ certificateNo: "ABC1234", blockers: [] });

    // Not visible to the employee before release.
    as(EMP);
    expect((await detail(id)).status).toBe(404);
    expect((await list()).forms).toEqual([]);
    expect((await act(id, { action: "request-release" })).status).toBe(403);

    as(HR);
    res = await act(id, { action: "request-release" });
    expect(res.status).toBe(200);
    const requestId = (await res.json()).form16.approvalRequestId;
    expect(requestId).toBeTruthy();
    expect((await act(id, { action: "request-release" })).status).toBe(409);
    expect((await generate(lastFy, ["e-emp"])).status).toBe(409);
    expect((await act(id, { action: "attach-part-a", documentId: "doc-pdf", certificateNo: "ZZZ9999" })).status).toBe(409);

    await decide(ADMIN, requestId, "APPROVE");
    const released = await shared.db.form16.findUniqueOrThrow({ where: { id } });
    expect(released).toMatchObject({ status: "RELEASED", releasedById: "u-admin" });
    expect(await shared.db.notification.count({ where: { userId: "u-emp", link: "/tax/form16" } })).toBe(1);
    expect(await shared.db.auditLog.count({ where: { entityId: id, action: "FORM16_RELEASED" } })).toBe(1);

    // The employee sees their own released Form 16, with Part A from the documents API and the full PAN.
    as(EMP);
    const mine = await list();
    expect(mine.forms.map((f: { id: string }) => f.id)).toEqual([id]);
    res = await detail(id);
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view.partA.url).toBe("/api/documents?id=doc-pdf");
    expect(view.employee.pan).toBe("abcde1234f");
    expect(view.partBLabel).toMatch(/prepared by the employer/);
    expect(view.approvals).toEqual([]);
    as(EMP2);
    expect((await detail(id)).status).toBe(404);
    expect((await list()).forms).toEqual([]);

    // Withdrawal hides it again and tells the employee.
    as(HR);
    expect((await act(id, { action: "withdraw", reason: "x" })).status).toBe(400);
    expect((await act(id, { action: "withdraw", reason: "Wrong certificate attached" })).status).toBe(200);
    as(EMP);
    expect((await detail(id)).status).toBe(404);
    expect(await shared.db.notification.count({ where: { userId: "u-emp", link: "/tax/form16" } })).toBe(2);
    // A new Part A brings it back to draft for another release.
    as(HR);
    expect((await act(id, { action: "attach-part-a", documentId: "doc-pdf", certificateNo: "ABC1235" })).status).toBe(200);
    expect((await shared.db.form16.findUniqueOrThrow({ where: { id } })).status).toBe("DRAFT");
  });

  it("returns to draft when the release is rejected or cancelled", async () => {
    const res = await generate(lastFy, ["e-emp2"]);
    const id = (await res.json()).results[0].id;
    expect((await act(id, { action: "attach-part-a", documentId: "doc-pdf2", certificateNo: "QWE1234" })).status).toBe(200);
    let requestId = (await (await act(id, { action: "request-release" })).json()).form16.approvalRequestId;
    await decide(ADMIN, requestId, "REJECT", "Certificate number does not match TRACES");
    expect(await shared.db.form16.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "DRAFT", approvalRequestId: null });

    requestId = (await (await act(id, { action: "request-release" })).json()).form16.approvalRequestId;
    await shared.db.$transaction((tx) => cancelApproval(tx, { requestId, session: sessionOf(HR), reason: "Regenerating Part B" }));
    expect(await shared.db.form16.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "DRAFT", approvalRequestId: null });
    as(EMP2);
    expect((await detail(id)).status).toBe(404);
  });

  it("refuses the old regime without a published rule", async () => {
    await shared.db.taxDeclaration.create({ data: { companyId: "c", employeeId: "e-admin", fy: lastFy, regime: "OLD", status: "SUBMITTED", itemsJson: [] } });
    await shared.db.payslip.create({ data: { payrollRunId: "run-0", employeeId: "e-admin", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 10_000, totalDeductions: 0, netPay: 10_000, componentsJson: { lines: [] } } });
    const res = await generate(lastFy, ["e-admin"]);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/No published old-regime income tax rule/);
  });
});
