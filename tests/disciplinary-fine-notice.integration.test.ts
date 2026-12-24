import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * A proposed FINE above the pay policy's monthly cap: the proposer gets the
 * warning with the figures, and the approval carries a notice without wage
 * figures that its approvers see in the inbox description. The notice never
 * blocks the approval.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", employeeId: "e-hr" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval } from "../src/lib/approvals";
import "../src/lib/handlers/disciplinary";
import { POST as raise } from "../src/app/api/disciplinary/route";
import { POST as caseAction } from "../src/app/api/disciplinary/[id]/route";
import { GET as inbox } from "../src/app/api/approvals/route";
import { GET as approvalDetail } from "../src/app/api/approvals/[id]/route";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const iso = (date: Date) => date.toISOString().slice(0, 10);
const as = (sub: string, role: string, employeeId: string) => { shared.sub = sub; shared.role = role; shared.employeeId = employeeId; };

describe("fine-cap notice for approvers", () => {
  let t: TestDb;
  let today: Date;

  beforeAll(async () => {
    t = await startTestDb("disciplinary-fine-notice");
    const db = t.db;
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-w1", "EMPLOYEE"), user("u-w2", "EMPLOYEE")] });
    const employee = (id: string, userId: string, extra: Record<string, unknown> = {}) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, ...extra });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-w1", "u-w1", { baseSalary: 10000 }), employee("e-w2", "u-w2", { baseSalary: 10000 })] });
    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  }, 120_000);

  /** Raise a case, issue a show-cause whose reply date has passed, then propose a fine. */
  async function proposeFine(employeeId: string, fineAmount: number) {
    as("u-hr", "HR", "e-hr");
    const raised = await raise(send("POST", "/api/disciplinary", {
      category: "Absence without leave", severity: "MAJOR", description: "Absent on the night shift without intimation; supervisor report attached.",
      employeeId, incidentDate: iso(addCalendarDays(today, -2)),
    }), undefined);
    expect(raised.status).toBe(201);
    const kase = (await raised.json()).case as { id: string };
    expect((await caseAction(send("POST", `/api/disciplinary/${kase.id}`, { action: "show_cause", replyDays: 3 }), ctx(kase.id))).status).toBe(200);
    const due = await shared.db.disciplinaryEvent.findFirstOrThrow({ where: { caseId: kase.id, kind: "REPLY_DUE" } });
    await shared.db.disciplinaryEvent.update({ where: { id: due.id }, data: { on: addCalendarDays(today, -1) } });
    const res = await caseAction(send("POST", `/api/disciplinary/${kase.id}`, { action: "propose", proposed: "FINE", fineAmount, note: "No reply received in time" }), ctx(kase.id));
    expect(res.status).toBe(200);
    return { caseId: kase.id, ...(await res.json()) as { warning: string | null; approvalRequestId: string } };
  }

  it("shows approvers the notice in the inbox and the request detail, without wage figures", async () => {
    // Default policy: 3% of 10000 = 300 a month for at most 3 months (900): 1500 cannot be recovered in full.
    const proposed = await proposeFine("e-w1", 1500);
    expect(proposed.warning).toMatch(/at most 900.00 can be recovered/);
    as("u-admin", "ADMIN", "e-admin");
    const list = await (await inbox(send("GET", "/api/approvals"), undefined)).json() as { waiting: { id: string; description: string | null }[] };
    const item = list.waiting.find((row) => row.id === proposed.approvalRequestId)!;
    expect(item.description).toMatch(/^Disciplinary action\. The fine is more than the 3% monthly fine cap of the employee's wages, so payroll recovers it in instalments and cannot recover all of it within the 3-month recovery period/);
    expect(item.description).not.toMatch(/10000|900|300\.00/);
    const detail = await (await approvalDetail(send("GET", `/api/approvals/${proposed.approvalRequestId}`), ctx(proposed.approvalRequestId))).json() as { request: { description: string } };
    expect(detail.request.description).toBe(item.description);
    // Kept in the proposal's audit entry too; the approval still decides the case.
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { entityId: proposed.caseId, action: "DISCIPLINARY_PROPOSED" } });
    expect((audit.metaJson as { approverNotice?: string }).approverNotice).toBe(item.description!.replace(/^Disciplinary action\. /, "").replace(/ Review the show-cause.*$/, ""));
    await shared.db.$transaction((tx) => decideApproval(tx, { requestId: proposed.approvalRequestId, session: { sub: "u-admin", role: "ADMIN", companyId: "c", employeeId: "e-admin" }, decision: "APPROVE" }));
    expect(await shared.db.disciplinaryCase.findUniqueOrThrow({ where: { id: proposed.caseId } })).toMatchObject({ status: "DECIDED", action: "FINE" });
  });

  it("adds nothing for a fine within the cap", async () => {
    const proposed = await proposeFine("e-w2", 250);
    expect(proposed.warning).toBeNull();
    as("u-admin", "ADMIN", "e-admin");
    const list = await (await inbox(send("GET", "/api/approvals"), undefined)).json() as { waiting: { id: string; description: string | null }[] };
    expect(list.waiting.find((row) => row.id === proposed.approvalRequestId)!.description).toMatch(/^Disciplinary action\. Review the show-cause/);
  });
});
