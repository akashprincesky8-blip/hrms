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
 * Control tower against a real embedded PostgreSQL: every tile's count
 * matches the seeded records, plant restriction and the plant filter narrow
 * them, sections and pay totals disappear without their permission, and
 * unconfigured sources say "not set up" instead of zero.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET } from "../src/app/api/control-tower/route";
import { addCalendarDays, dateOnlyInTimeZone, monthStart } from "../src/lib/utils";
import { shiftMonth } from "../src/lib/control-tower";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR1: Who = { sub: "u-hr1", role: "HR", employeeId: "e-hr1" }; // limited to plant L1
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const ADMIN2: Who = { sub: "u2-admin", role: "ADMIN", employeeId: "e2-admin", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };

interface TileJson { key: string; value: number | string | null; unit?: string; tone: string; state?: string; href: string | null; definition: string; breakdown?: { label: string; value: number | string }[] }
interface SectionJson { key: string; tiles: TileJson[]; notes?: string[] }

async function get(path: string) {
  const res = await GET(new Request(`http://localhost${path}`), undefined);
  return { status: res.status, body: await res.json(), headers: res.headers };
}
async function section(key: string, plantId?: string): Promise<SectionJson | null> {
  const res = await get(`/api/control-tower?section=${key}${plantId ? `&plantId=${plantId}` : ""}`);
  expect(res.status).toBe(200);
  return res.body.section;
}
function tile(s: SectionJson | null, key: string): TileJson {
  const found = s?.tiles.find((t) => t.key === key);
  if (!found) throw new Error(`tile ${key} missing from ${s?.key}: ${s?.tiles.map((t) => t.key).join(", ")}`);
  return found;
}
const has = (s: SectionJson | null, key: string) => !!s?.tiles.some((t) => t.key === key);
const row = (t: TileJson, label: string) => t.breakdown?.find((b) => b.label === label)?.value;

describe("control tower", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let today: Date;
  let db: PrismaClient;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-tower-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const d = (n: number) => addCalendarDays(today, n);
    const month = today.toISOString().slice(0, 7);
    const last = shiftMonth(month, -1);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

    await db.company.createMany({ data: [
      { id: "c", name: "Company", code: "C", modulesJson: { contractors: true } },
      { id: "c2", name: "Bare", code: "C2" },
    ] });
    await db.location.createMany({ data: [
      { id: "L1", companyId: "c", name: "Plant One", state: "MH", factoryLicenceValidTo: d(10) },
      { id: "L2", companyId: "c", name: "Plant Two", state: "KA" },
    ] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hr1", "HR"), user("u-mgr", "MANAGER"), user("u2-admin", "ADMIN", "c2")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "L1" } });
    const employee = (id: string, userId: string | null, locationId: string | null, extra: Record<string, unknown> = {}) => ({
      id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId, ...extra,
    });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin", "L1"), employee("e-hr", "u-hr", "L1"), employee("e-hr1", "u-hr1", "L1"), employee("e-mgr", "u-mgr", "L1"),
      employee("e-w1", null, "L1"), employee("e-w2", null, "L1"),
      employee("e-left", null, "L1", { status: "EXITED", dateOfLeaving: monthStart(month) }),
      employee("e-w3", null, "L2"), employee("e-w4", null, "L2"), employee("e-new", null, "L2", { dateOfJoining: today }),
      employee("e-cw1", null, "L2", { employmentType: "CONTRACT" }), employee("e-cw2", null, "L2", { employmentType: "CONTRACT" }),
      employee("e-np", null, null),
      { ...employee("e2-admin", "u2-admin", null), companyId: "c2" },
    ] });

    // Attendance (before any lock or payroll run of the month exists).
    await db.attendanceRecord.createMany({ data: [
      { companyId: "c", employeeId: "e-w1", date: today, status: "PRESENT", checkInAt: new Date() },
      { companyId: "c", employeeId: "e-w2", date: today, status: "LATE", checkInAt: new Date() },
      { companyId: "c", employeeId: "e-w3", date: today, status: "ON_LEAVE" },
      { companyId: "c", employeeId: "e-w4", date: today, status: "ABSENT" },
      { companyId: "c", employeeId: "e-w1", date: d(-1), status: "PRESENT", checkInAt: ago(1) },
      { companyId: "c", employeeId: "e-w3", date: d(-1), status: "PRESENT", checkInAt: ago(1), checkOutAt: ago(0.7) },
    ] });
    await db.attendancePeriod.createMany({ data: [
      { companyId: "c", month: last, locationId: "L1", status: "LOCKED" },
      { companyId: "c", month: last, locationId: "L2", status: "HR_PREPARED" },
    ] });
    await db.punchDevice.createMany({ data: [
      { companyId: "c", label: "Gate 1", code: "D1", keyHash: "x", locationId: "L1", createdBy: "u-admin", lastHeartbeatAt: new Date() },
      { companyId: "c", label: "Gate 2", code: "D2", keyHash: "x", locationId: "L2", createdBy: "u-admin", lastHeartbeatAt: ago(2 / 24) },
      { companyId: "c", label: "Old", code: "D3", keyHash: "x", locationId: "L2", createdBy: "u-admin", isActive: false },
    ] });
    await db.separation.createMany({ data: [
      { companyId: "c", employeeId: "e-w2", type: "RESIGNATION", stage: "REQUESTED", reason: "Moving", requestedOn: today, createdById: "u-admin" },
      { companyId: "c", employeeId: "e-w4", type: "RESIGNATION", stage: "NOTICE", reason: "Studies", requestedOn: d(-5), createdById: "u-admin" },
    ] });

    // Contract labour: two workers at L2 this month, one deployed two months back.
    const provider = await db.contractor.create({ data: { companyId: "c", name: "Labour Co" } });
    await db.contractorWorker.createMany({ data: [
      { contractorId: provider.id, name: "cw1", employeeId: "e-cw1", date: monthStart(month) },
      { contractorId: provider.id, name: "cw2", employeeId: "e-cw2", date: monthStart(month) },
      { contractorId: provider.id, name: "cw1", employeeId: "e-cw1", date: monthStart(shiftMonth(month, -2)) },
    ] });
    await db.contractorLicence.create({ data: { companyId: "c", contractorId: provider.id, kind: "CLRA_LICENCE", number: "CL-1", locationId: "L2", issuedOn: new Date("2020-01-01"), validTo: d(5), maxWorkers: 1 } });
    await db.contractorChallan.create({ data: { companyId: "c", contractorId: provider.id, kind: "PF", month: shiftMonth(month, -2), amount: 100, workerCount: 1, challanRef: "PF-1", paidOn: d(-30), status: "VERIFIED", createdById: "u-admin" } });

    // Approvals.
    const approval = (id: string, module: string, locationId: string | null, extra: Record<string, unknown> = {}) => ({
      id, companyId: "c", module, entityType: "X", entityId: id, title: id, stepsJson: [], locationId, ...extra,
    });
    await db.approvalRequest.createMany({ data: [
      approval("A1", "OFFER", "L1", { dueAt: ago(1), createdAt: ago(10) }),
      approval("A2", "INCREMENT", "L2", { dueAt: d(5), createdAt: ago(1) }),
      approval("A3", "DISCIPLINARY_ACTION", "L1", { createdAt: ago(0.5) }),
      approval("A4", "OFFER", "L1", { status: "APPROVED", createdAt: ago(30) }),
      approval("A5", "OFFER", null, { createdAt: ago(2) }),
    ] });

    // Payroll for last month, approved; holds; statutory rules and filings.
    const run = await db.payrollRun.create({ data: { companyId: "c", month: last, status: "LOCKED", approvedAt: new Date() } });
    const slip = (employeeId: string, netPay: number) => ({ payrollRunId: run.id, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: netPay, totalDeductions: 0, netPay, componentsJson: {} });
    await db.payslip.createMany({ data: [slip("e-w1", 1000.5), slip("e-w3", 2000)] });
    await db.salaryHold.createMany({ data: [
      { companyId: "c", employeeId: "e-w1", month: last, reason: "Documents", status: "HELD", requestedById: "u-admin" },
      { companyId: "c", employeeId: "e-w3", month: last, reason: "Documents", status: "PENDING", requestedById: "u-admin" },
    ] });
    await db.statutoryRule.createMany({ data: [
      { companyId: "c", kind: "PF", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "EPF", status: "PUBLISHED", createdById: "u-admin" },
      { companyId: "c", kind: "PT", state: "MH", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "MH PT", status: "PUBLISHED", createdById: "u-admin" },
      { companyId: "c", kind: "ESI", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "ESI draft", status: "DRAFT", createdById: "u-admin" },
    ] });
    await db.statutoryFiling.create({ data: { companyId: "c", kind: "PF_ECR", period: last, fileName: "ecr.txt", content: "x", fileSha256: "x", rowCount: 1, totalsJson: {}, status: "PAID", challanRef: "TRRN1", generatedById: "u-admin", payrollRunId: run.id } });

    // Expiries and training.
    await db.document.createMany({ data: [
      { employeeId: "e-w1", name: "Medical", category: "Medical", fileUrl: "/x", expiryDate: d(-3) },
      { employeeId: "e-w3", name: "Passport", category: "Passport", fileUrl: "/x", expiryDate: d(10) },
    ] });
    const p1 = await db.trainingProgram.create({ data: { companyId: "c", title: "Safety induction", isMandatory: true } });
    const p2 = await db.trainingProgram.create({ data: { companyId: "c", title: "Crane", isMandatory: true, locationId: "L2" } });
    await db.trainingProgram.create({ data: { companyId: "c", title: "Optional", isMandatory: false } });
    await db.trainingCertificate.createMany({ data: [
      { companyId: "c", employeeId: "e-w1", programId: p1.id, certifiedOn: d(-100), issuedById: "u-admin" },
      { companyId: "c", employeeId: "e-w2", programId: p1.id, certifiedOn: d(-400), expiresOn: d(-1), issuedById: "u-admin" },
      { companyId: "c", employeeId: "e-w3", programId: p2.id, certifiedOn: d(-10), expiresOn: d(100), issuedById: "u-admin" },
    ] });

    // Talent.
    await db.jobRequisition.createMany({ data: [
      { companyId: "c", title: "Fitters", locationId: "L1", headcount: 3, filledCount: 1, reason: "EXPANSION", reasonNote: "x", status: "APPROVED", requestedById: "u-admin" },
      { companyId: "c", title: "Welder", locationId: "L2", reason: "REPLACEMENT", reasonNote: "x", status: "PENDING", requestedById: "u-admin" },
      { companyId: "c", title: "Analyst", headcount: 1, reason: "NEW_POSITION", reasonNote: "x", status: "APPROVED", requestedById: "u-admin" },
    ] });
    const o1 = await db.jobOpening.create({ data: { companyId: "c", title: "Fitter", locationId: "L1", openings: 2 } });
    const o2 = await db.jobOpening.create({ data: { companyId: "c", title: "Welder", locationId: "L2", openings: 1 } });
    const o3 = await db.jobOpening.create({ data: { companyId: "c", title: "Old", locationId: "L1", openings: 5, isOpen: false } });
    const app = (openingId: string, name: string, stage: string) => db.jobApplication.create({ data: { openingId, candidateName: name, email: `${name}@example.test`, stage, companyId: "c" } });
    await app(o1.id, "a1", "APPLIED");
    const a2 = await app(o1.id, "a2", "INTERVIEW");
    await app(o1.id, "a3", "REJECTED");
    const a4 = await app(o2.id, "a4", "SCREENING");
    await app(o3.id, "a5", "APPLIED");
    await db.offer.createMany({ data: [
      { companyId: "c", applicationId: a2.id, locationId: "L1", basicMonthly: 1, ctcAnnual: 1, joiningDate: d(30), expiresOn: d(-1), status: "SENT", createdById: "u-admin" },
      { companyId: "c", applicationId: a4.id, locationId: "L2", basicMonthly: 1, ctcAnnual: 1, joiningDate: d(30), expiresOn: d(10), status: "PENDING", createdById: "u-admin" },
    ] });
    const cycle = await db.appraisalCycle.create({ data: { companyId: "c", name: "FY26", periodFrom: new Date("2025-04-01"), periodTo: new Date("2026-03-31"), status: "OPEN", weightageJson: {}, slabsJson: [], createdById: "u-admin" } });
    await db.appraisalCycle.create({ data: { companyId: "c", name: "FY25", periodFrom: new Date("2024-04-01"), periodTo: new Date("2025-03-31"), status: "CLOSED", weightageJson: {}, slabsJson: [], createdById: "u-admin" } });
    const appraisal = (employeeId: string, status: string) => ({ companyId: "c", cycleId: cycle.id, employeeId, cycleName: "FY26", periodFrom: new Date("2025-04-01"), periodTo: new Date("2026-03-31"), status });
    await db.appraisal.createMany({ data: [appraisal("e-w1", "APPROVED"), appraisal("e-w2", "SELF_SUBMITTED"), appraisal("e-w3", "APPROVED")] });
    const kase = (employeeId: string, caseNo: string, status: string) => ({ companyId: "c", employeeId, caseNo, category: "Conduct", incidentDate: d(-3), description: "x", status: status as never, createdById: "u-admin" });
    await db.disciplinaryCase.createMany({ data: [kase("e-w1", "D1", "ENQUIRY"), kase("e-w3", "D2", "OPEN"), kase("e-w4", "D3", "CLOSED")] });
    const asset = await db.asset.create({ data: { companyId: "c", name: "Laptop", category: "IT" } });
    await db.assetAssignment.create({ data: { assetId: asset.id, employeeId: "e-left", assignedAt: d(-200) } });
    await db.assetRecovery.create({ data: { companyId: "c", assetId: asset.id, employeeId: "e-left", reason: "Not returned", serviceMonths: 12, bookValue: 100, conditionFactor: 1, proposedAmount: 100, workingJson: {}, requestedById: "u-admin" } });

    // Safety.
    await db.safetyIncident.createMany({ data: [
      { companyId: "c", locationId: "L1", type: "INJURY", severity: "HIGH", description: "x" },
      { companyId: "c", locationId: "L2", type: "HAZARD", severity: "LOW", description: "x", status: "INVESTIGATING" },
      { companyId: "c", locationId: "L1", type: "NEAR_MISS", severity: "MEDIUM", description: "x", status: "CLOSED" },
    ] });
  }, 240_000);

  beforeEach(() => as(ADMIN));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("lists plants and sections, never cached", async () => {
    const res = await get("/api/control-tower");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.body.allPlants).toBe(true);
    expect(res.body.plants.map((p: { id: string }) => p.id)).toEqual(["L1", "L2"]);
    expect(res.body.sections.map((s: { key: string }) => s.key)).toEqual(["workforce", "attendance", "approvals", "payroll", "compliance", "talent", "safety"]);
    expect((await get("/api/control-tower?section=nope")).status).toBe(400);
    expect((await get("/api/control-tower?plantId=missing")).status).toBe(404);
    const one = await get("/api/control-tower?section=approvals");
    expect(one.headers.get("cache-control")).toBe("private, no-store");
  });

  it("workforce counts match the seeded employees", async () => {
    const s = await section("workforce");
    const head = tile(s, "headcount");
    expect(head.value).toBe(12);
    expect(row(head, "Plant One")).toBe(6);
    expect(row(head, "Plant Two")).toBe(5);
    expect(row(head, "No plant set")).toBe(1);
    expect(head.href).toBe("/employees");
    expect(head.definition).toMatch(/not exited/);
    expect(tile(s, "joiners").value).toBe(1);
    expect(tile(s, "leavers").value).toBe(1);
    const seps = tile(s, "separations");
    expect([seps.value, seps.tone, row(seps, "Awaiting decision"), row(seps, "Serving notice")]).toEqual([2, "watch", 1, 1]);
    expect(tile(s, "contractLabour").value).toBe(2);
  });

  it("attendance today, devices and last month's lock", async () => {
    const s = await section("attendance");
    expect(tile(s, "present").value).toBe(2);
    expect(tile(s, "late").value).toBe(1);
    expect(tile(s, "onLeave").value).toBe(1);
    expect(tile(s, "absent").value).toBe(1);
    expect(tile(s, "noPunch")).toMatchObject({ value: 8, tone: "watch" });
    expect(tile(s, "incompletePunches")).toMatchObject({ value: 1, tone: "watch" });
    const devices = tile(s, "offlineDevices");
    expect(devices).toMatchObject({ value: 1, tone: "action", href: "/attendance/devices" });
    expect(row(devices, "Plant Two")).toBe("1 of 1 not reporting");
    const lock = tile(s, "lock");
    expect(lock).toMatchObject({ value: 1, unit: "of 2", tone: "watch" });
    expect(row(lock, "Plant One")).toBe("Locked");
    expect(row(lock, "Plant Two")).toBe("Prepared by HR");
  });

  it("approvals: pending by module, overdue and oldest age", async () => {
    const s = await section("approvals");
    const pending = tile(s, "pending");
    expect(pending.value).toBe(4);
    expect(row(pending, "Offer letter")).toBe(2);
    expect(row(pending, "Disciplinary action")).toBe(1);
    expect(tile(s, "overdue")).toMatchObject({ value: 1, tone: "action" });
    expect(tile(s, "oldest")).toMatchObject({ value: 10, unit: "days", tone: "action" });
  });

  it("payroll, holds and statutory returns", async () => {
    const s = await section("payroll");
    expect(tile(s, "payrollRun")).toMatchObject({ value: "Approved", tone: "ok" });
    expect(tile(s, "netPay")).toMatchObject({ value: 3000.5, unit: "INR" });
    const holds = tile(s, "heldSalaries");
    expect([holds.value, row(holds, "Hold awaiting approval")]).toEqual([1, 1]);
    const returns = tile(s, "returns");
    expect(returns).toMatchObject({ value: 1, unit: "of 2", tone: "watch" }); // PT (MH) not generated; ESI has no published rule
    expect(row(returns, "PF ECR")).toBe("Challan recorded");
    expect(row(returns, "PT return (MH)")).toBe("Not generated");
    expect(tile(s, "challans")).toMatchObject({ value: 1, unit: "of 2" });
  });

  it("compliance: expiries, factory licences, training gaps, providers", async () => {
    const s = await section("compliance");
    const expired = tile(s, "expired");
    expect([expired.value, expired.tone, row(expired, "Document"), row(expired, "Training certificate")]).toEqual([2, "action", 1, 1]);
    const due = tile(s, "expiring");
    expect([due.value, due.tone, row(due, "Document"), row(due, "Contractor licence")]).toEqual([2, "watch", 1, 1]);
    expect(tile(s, "factoryLicences")).toMatchObject({ value: 1, unit: "of 1", tone: "watch" });
    const gaps = tile(s, "trainingGaps");
    expect([gaps.value, row(gaps, "Safety induction"), row(gaps, "Crane")]).toEqual([15, "11 of 12", "4 of 5"]);
    expect(tile(s, "contractorStatus")).toMatchObject({ value: 1, unit: "of 1", tone: "action" });
    expect(tile(s, "headcountBreaches")).toMatchObject({ value: 1, tone: "action" });
    expect(tile(s, "missingChallans")).toMatchObject({ value: 1, tone: "action" }); // ESI for the month with a deployment
  });

  it("talent: requisitions, pipeline, offers, appraisals, cases, assets", async () => {
    const s = await section("talent");
    const req = tile(s, "requisitions");
    expect([req.value, req.tone, row(req, "Positions still to fill"), row(req, "Awaiting approval")]).toEqual([2, "watch", 3, 1]);
    expect(tile(s, "openings").value).toBe(3);
    const pipeline = tile(s, "candidates");
    expect([pipeline.value, row(pipeline, "Applied"), row(pipeline, "Screening"), row(pipeline, "Interview")]).toEqual([3, 1, 1, 1]);
    const offers = tile(s, "offers");
    expect([offers.value, offers.tone, row(offers, "Sent and past expiry")]).toEqual([2, "action", 1]);
    const cycle = s!.tiles.find((t) => t.key.startsWith("appraisal:"))!;
    expect(cycle).toMatchObject({ label: "Appraisals final: FY26", value: 67, unit: "% of 3" });
    expect(s!.tiles.filter((t) => t.key.startsWith("appraisal:"))).toHaveLength(1); // closed cycle left out
    expect(tile(s, "disciplinary").value).toBe(2);
    expect(tile(s, "assetRecoveries").value).toBe(1);
    expect(tile(s, "unreturnedAssets").value).toBe(1);
  });

  it("safety: open incidents by severity", async () => {
    const s = await section("safety");
    const open = tile(s, "openIncidents");
    expect([open.value, open.tone, row(open, "High"), row(open, "Low"), row(open, "Medium")]).toEqual([2, "action", 1, 1, 0]);
  });

  it("the plant filter narrows every figure to that plant", async () => {
    const w = await section("workforce", "L2");
    expect(tile(w, "headcount").value).toBe(5);
    expect(tile(w, "joiners").value).toBe(1);
    expect(tile(w, "contractLabour").value).toBe(2);
    const a = await section("attendance", "L2");
    expect([tile(a, "present").value, tile(a, "onLeave").value, tile(a, "absent").value, tile(a, "noPunch").value]).toEqual([0, 1, 1, 3]);
    const c = await section("compliance", "L2");
    expect(tile(c, "expired").value).toBe(0);
    expect(tile(c, "expiring").value).toBe(2);
    expect(tile(c, "missingChallans").state).toBe("company_only");
    const p = await section("payroll", "L2");
    expect(tile(p, "netPay").value).toBe(2000);
    expect(has(p, "returns")).toBe(true);
    expect(tile(p, "returns").state).toBe("company_only"); // KA has no published PT rule; PF is company-wide
  });

  it("a plant-limited user sees only their plant and cannot pick another", async () => {
    as(HR1);
    const meta = await get("/api/control-tower");
    expect(meta.body.allPlants).toBe(false);
    expect(meta.body.plants.map((p: { id: string }) => p.id)).toEqual(["L1"]);
    expect((await get("/api/control-tower?section=workforce&plantId=L2")).status).toBe(403);

    const w = await section("workforce");
    expect(tile(w, "headcount").value).toBe(6);
    expect([tile(w, "joiners").value, tile(w, "leavers").value, tile(w, "separations").value, tile(w, "contractLabour").value]).toEqual([0, 1, 1, 0]);
    const a = await section("attendance");
    expect([tile(a, "present").value, tile(a, "late").value, tile(a, "onLeave").value, tile(a, "absent").value, tile(a, "noPunch").value]).toEqual([2, 1, 0, 0, 4]);
    expect(tile(a, "offlineDevices")).toMatchObject({ value: 0, tone: "ok" });
    expect(tile(a, "lock")).toMatchObject({ value: 0, unit: "of 1", tone: "ok" });
    const ap = await section("approvals");
    expect(tile(ap, "pending").value).toBe(2);
    expect(tile(ap, "overdue").value).toBe(1);
    const p = await section("payroll");
    expect(tile(p, "netPay").value).toBe(1000.5);
    expect(tile(p, "heldSalaries").value).toBe(1);
    const returns = tile(p, "returns");
    expect([returns.value, returns.unit, row(returns, "PT return (MH)")]).toEqual([1, "of 1", "Not generated"]);
    expect(row(returns, "PF ECR")).toBeUndefined();
    const c = await section("compliance");
    expect([tile(c, "expired").value, tile(c, "expiring").value]).toEqual([2, 0]);
    expect(tile(c, "trainingGaps").value).toBe(5);
    expect(tile(c, "contractorStatus").state).toBe("company_only");
    expect(tile(c, "headcountBreaches").value).toBe(0);
    const t = await section("talent");
    expect([tile(t, "requisitions").value, tile(t, "openings").value, tile(t, "candidates").value, tile(t, "offers").value, tile(t, "disciplinary").value]).toEqual([1, 2, 2, 1, 1]);
    expect(t!.tiles.find((x) => x.key.startsWith("appraisal:"))?.value).toBe(50);
    const safety = await section("safety");
    expect(tile(safety, "openIncidents").value).toBe(1);
  });

  it("hides sections and tiles without the module permission, and pay without pay permission", async () => {
    as(MGR);
    expect((await get("/api/control-tower")).status).toBe(403); // controltower.view is ADMIN/HR by default
    await db.rolePermission.create({ data: { companyId: "c", role: "MANAGER", permission: "controltower.view", scope: "COMPANY" } });
    try {
      const meta = await get("/api/control-tower");
      expect(meta.status).toBe(200);
      expect(meta.body.sections.map((s: { key: string }) => s.key)).toEqual(["approvals", "safety"]);
      for (const key of ["workforce", "attendance", "payroll", "compliance", "talent"]) expect(await section(key)).toBeNull();
      const ap = await section("approvals");
      expect(tile(ap, "pending").value).toBe(3); // disciplinary approvals need disciplinary.view
    } finally {
      await db.rolePermission.deleteMany({ where: { companyId: "c", role: "MANAGER" } });
    }

    as(HR);
    await db.rolePermission.createMany({ data: [
      { companyId: "c", role: "HR", permission: "employees.pay.view", scope: "NONE" },
      { companyId: "c", role: "HR", permission: "disciplinary.view", scope: "NONE" },
      { companyId: "c", role: "HR", permission: "separations.view", scope: "NONE" },
    ] });
    try {
      const p = await section("payroll");
      expect(has(p, "payrollRun")).toBe(true);
      expect(has(p, "netPay")).toBe(false);
      const t = await section("talent");
      expect(has(t, "disciplinary")).toBe(false);
      expect(has(t, "requisitions")).toBe(true);
      expect(has(await section("workforce"), "separations")).toBe(false);
      expect(tile(await section("approvals"), "pending").value).toBe(3);
    } finally {
      await db.rolePermission.deleteMany({ where: { companyId: "c", role: "HR" } });
    }
    expect(has(await section("payroll"), "netPay")).toBe(true);
  });

  it("reports sources that are not configured as not set up, not zero", async () => {
    as(ADMIN2);
    const w = await section("workforce");
    expect(tile(w, "headcount").value).toBe(1);
    expect(tile(w, "contractLabour")).toMatchObject({ value: null, state: "not_set_up" });
    const a = await section("attendance");
    expect(tile(a, "offlineDevices")).toMatchObject({ value: null, state: "not_set_up" });
    expect(tile(a, "lock").breakdown).toEqual([{ label: "Whole company", value: "Not started", tone: "action" }]);
    const p = await section("payroll");
    expect(tile(p, "payrollRun")).toMatchObject({ value: "Not run", tone: "action" });
    expect(tile(p, "netPay").value).toBeNull();
    expect(tile(p, "returns")).toMatchObject({ value: null, state: "not_set_up" });
    expect(has(p, "challans")).toBe(false);
    const c = await section("compliance");
    expect(tile(c, "factoryLicences").state).toBe("not_set_up");
    expect(tile(c, "trainingGaps").state).toBe("not_set_up");
    expect(tile(c, "contractorCompliance").state).toBe("not_set_up");
    expect(c!.tiles.find((t) => t.key === "expired")?.breakdown?.some((b) => b.label === "Contractor licence")).toBe(false);
    expect(await section("safety")).toBeNull();
    // Another tenant's data never leaks in.
    expect(tile(await section("approvals"), "pending").value).toBe(0);
  });
});
