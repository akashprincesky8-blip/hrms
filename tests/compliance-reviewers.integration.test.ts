import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Compliance reviewers chosen in Settings -> Permissions (stored per company,
 * C01) approve compensation schedules; the env list keeps working. Also: an
 * issued GST invoice is cancelled only with a reason (C26).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listReviewers, PUT as saveReviewers } from "../src/app/api/settings/compliance-reviewers/route";
import { GET as listPolicies, POST as policy } from "../src/app/api/compensation/route";
import { PATCH as updateInvoice } from "../src/app/api/invoices/[id]/route";

type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const ADMIN2: Who = { sub: "u-admin2", role: "ADMIN", employeeId: "e-admin2" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; };
const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });

const terms = {
  state: "Test state", category: "Test category", eligibility: "Test only", source: "Synthetic fixture", minimum: 12000,
  pfWageCeiling: 15000, pfEmployeeRate: 10, pfEmployerRate: 11, esiGrossCeiling: 21000, esiEmployeeRate: 1, esiEmployerRate: 2,
  insurance: 0, mediclaim: 0, transport: 0, food: 0, gratuityProvision: 0, welfareEmployee: 0, welfareEmployer: 0,
  ptAnnualSlabs: [{ from: 0, to: 999999, monthly: 10 }],
};

describe("compliance reviewers and invoice cancellation", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await startTestDb("compliance-reviewers");
    const db = t.db;
    shared.db = db;
    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.company.create({ data: { id: "other", name: "Other", code: "O" } });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {} } });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-emp", "EMPLOYEE"), user("u-foreign", "ADMIN", "other")] });
    const employee = (id: string, userId: string | null) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-admin2", "u-admin2"), employee("e-hr", "u-hr"), employee("e-w", null)] });
  }, 240_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  it("lets an administrator designate reviewers, and only active admins of the company", async () => {
    as(ADMIN);
    const listed = await (await listReviewers(send("GET", "/api/settings/compliance-reviewers"), undefined)).json();
    expect(listed.admins.map((a: { id: string }) => a.id).sort()).toEqual(["u-admin", "u-admin2"]);
    expect(listed.admins.every((a: { selected: boolean }) => !a.selected)).toBe(true);

    for (const bad of [["u-hr"], ["u-foreign"], ["u-emp"]]) {
      expect((await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: bad }), undefined)).status).toBe(400);
    }
    as(HR);
    expect((await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin"] }), undefined)).status).toBe(403);

    as(ADMIN);
    expect(listed.self).toBe("u-admin");
    // Nobody designates themselves: another administrator must add them.
    const selfAdd = await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin", "u-admin2"] }), undefined);
    expect(selfAdd.status).toBe(403);
    expect((await selfAdd.json()).error).toMatch(/another administrator must designate you/i);
    const saved = await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin2"] }), undefined);
    expect(saved.status, await saved.clone().text()).toBe(200);
    // The other administrator is told; the one who saved is not.
    expect(await shared.db.notification.count({ where: { userId: "u-admin2", title: "Compliance reviewers changed" } })).toBe(1);
    expect(await shared.db.notification.count({ where: { userId: "u-admin", title: "Compliance reviewers changed" } })).toBe(0);
    as(ADMIN2);
    expect((await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin2", "u-admin"] }), undefined)).status).toBe(200);
    expect((await shared.db.companySettings.findUniqueOrThrow({ where: { companyId: "c" } })).complianceReviewerIds).toEqual(["u-admin2", "u-admin"]);
    expect(await shared.db.notification.count({ where: { userId: "u-admin", title: "Compliance reviewers changed" } })).toBe(1);
    expect(await shared.db.auditLog.count({ where: { action: "COMPLIANCE_REVIEWERS_UPDATED" } })).toBe(2);
    // Keeping yourself while changing others is allowed; an unchanged list writes nothing.
    as(ADMIN);
    expect((await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin2", "u-admin"] }), undefined)).status).toBe(200);
    expect(await shared.db.auditLog.count({ where: { action: "COMPLIANCE_REVIEWERS_UPDATED" } })).toBe(2);
  });

  it("approves a schedule by a designated reviewer, never by the proposer or the subject", async () => {
    as(HR);
    expect((await policy(send("POST", "/api/compensation", { action: "propose", code: "E-W", start: "2031-04", end: "2032-03", terms }), undefined)).status).toBe(200);
    expect((await policy(send("POST", "/api/compensation", { action: "propose", code: "E-ADMIN", start: "2031-04", end: "2032-03", terms }), undefined)).status).toBe(200);
    const worker = await shared.db.compensationPolicy.findFirstOrThrow({ where: { employeeId: "e-w" } });
    const own = await shared.db.compensationPolicy.findFirstOrThrow({ where: { employeeId: "e-admin" } });
    const review = (id: string) => policy(send("POST", "/api/compensation", { action: "review", id, approve: true, note: "Checked the notification" }), undefined);

    // HR cannot review at all; the admin cannot review their own schedule.
    expect((await review(worker.id)).status).toBe(403);
    as(ADMIN);
    expect((await (await listPolicies(send("GET", "/api/compensation"), undefined)).json()).canReview).toBe(true);
    expect((await review(own.id)).status).toBe(409);
    expect((await review(worker.id)).status).toBe(200);
    as(ADMIN2);
    expect((await review(own.id)).status).toBe(200);

    // Removed from the list (or no longer an admin): no review right.
    as(ADMIN);
    await saveReviewers(send("PUT", "/api/settings/compliance-reviewers", { userIds: ["u-admin2"] }), undefined);
    expect((await (await listPolicies(send("GET", "/api/compensation"), undefined)).json()).canReview).toBe(false);
    as(ADMIN2);
    expect((await (await listPolicies(send("GET", "/api/compensation"), undefined)).json()).canReview).toBe(true);
    // A stored id stops counting once that user is no longer an administrator.
    await shared.db.user.update({ where: { id: "u-admin2" }, data: { role: "HR" } });
    expect((await (await listPolicies(send("GET", "/api/compensation"), undefined)).json()).canReview).toBe(false);
    await shared.db.user.update({ where: { id: "u-admin2" }, data: { role: "ADMIN" } });
  });

  it("keeps the COMPLIANCE_REVIEWERS environment list working", async () => {
    vi.stubEnv("COMPLIANCE_REVIEWERS", "u-admin");
    try {
      as(ADMIN);
      const body = await (await listPolicies(send("GET", "/api/compensation"), undefined)).json();
      expect(body.canReview).toBe(true);
      expect((await (await listReviewers(send("GET", "/api/settings/compliance-reviewers"), undefined)).json()).admins.find((a: { id: string }) => a.id === "u-admin").fromEnv).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows readable messages for invalid schedule fields", async () => {
    as(HR);
    const res = await policy(send("POST", "/api/compensation", { action: "propose", code: "E-W", start: "2033-04", end: "2034-03", terms: { ...terms, pfEmployeeRate: 120 } }), undefined);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Employee PF (%) must be 100 or less");
  });

  it("cancels an issued invoice only with a reason, kept in the audit log", async () => {
    const client = await shared.db.client.create({ data: { companyId: "c", code: "CLIENT1", name: "Client One" } });
    const invoice = await shared.db.invoice.create({ data: { companyId: "c", clientId: client.id, number: "INV-1", date: new Date("2031-05-01"), subtotal: 100, total: 118, status: "ISSUED" } });
    const patch = (data: unknown) => updateInvoice(send("PATCH", `/api/invoices/${invoice.id}`, data), { params: Promise.resolve({ id: invoice.id }) });
    as(ADMIN);
    const refused = await patch({ status: "CANCELLED" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("reason");
    const ok = await patch({ status: "CANCELLED", cancelReason: "Raised on the wrong client" });
    expect(ok.status, await ok.clone().text()).toBe(200);
    const log = await shared.db.auditLog.findFirstOrThrow({ where: { action: "INVOICE_UPDATED", entityId: invoice.id } });
    expect(log.metaJson).toMatchObject({ status: "CANCELLED", cancelReason: "Raised on the wrong client" });
  });
});
