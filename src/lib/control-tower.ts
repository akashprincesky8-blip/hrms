import { Prisma, type AttendancePeriodStatus, type FilingKind, type FilingStatus, type PayrollStatus, type PermissionScope, type PrismaClient, type Role } from "@prisma/client";
import { holidayOn } from "./attendance";
import { approvalModuleLabel } from "./approvals";
import { complianceOverview } from "./contractor-compliance";
import { collectExpiries, companyAlertPolicy, EXPIRY_KIND_LABELS, EXPIRY_KINDS, expiryStatus, type ExpiryKind } from "./expiry-alerts";
import { PERIOD_STATUS_LABELS } from "./attendance-lock";
import { moduleEnabled } from "./modules";
import { appraisalLabel } from "./performance";
import { permissionScope, scopeAtLeast, type Permission } from "./permissions";
import { normalizeStateCode } from "./plant-scope";
import { deviceHealth } from "./punch-log";
import { STAGE_LABELS, type Stage } from "./recruitment";
import {
  ESTABLISHMENT_LABEL, PLANT_REGISTRATION_SELECT, establishmentOf, expectedEstablishmentKeys, liableForReturn, normalizeEstablishmentCode, parseFilingScope, payslipPlant,
  slipState, toFilingSlip, type FilingSlip, type GeneratedFilingKind,
} from "./statutory-files";
import { managedPlantIds } from "./training";
import { addCalendarDays, monthStart } from "./utils";

/**
 * Management control tower: one screen of live operating figures, section by
 * section, for the plants the viewer may see.
 *
 * Every tile is a count or status read straight from the records (batched
 * count / groupBy queries, never one query per employee), carries the
 * definition of what it counts and links to the page that lists those
 * records. A source that is not configured (no punch machines, no published
 * statutory rules, contractors module off...) is reported as "not set up",
 * never as zero.
 *
 * Access: the page needs `controltower.view`; each section additionally needs
 * its module's permission at PLANT scope or wider (a TEAM or OWN grant is a
 * personal view, not a plant-level one, so the section stays hidden). The
 * section's plants are the intersection of the control-tower plants, the
 * module grant's plants and the optional plant filter. A restricted view
 * (any plant list) never shows company-wide figures that cannot be split by
 * plant (PF/ESI returns, labour-provider challans); those tiles say
 * "company-wide only" instead.
 */

export type Tone = "ok" | "watch" | "action" | "info";

export interface TileBreakdown { label: string; value: number | string; tone?: Tone; href?: string }

export interface Tile {
  key: string;
  label: string;
  /** null when the figure cannot be given (see `state`). */
  value: number | string | null;
  unit?: string;
  tone: Tone;
  /** What exactly is counted. */
  definition: string;
  /** Page listing the underlying records; null when the product has no such page. */
  href: string | null;
  /** not_set_up: the source is not configured; company_only: only shown for the whole company. */
  state?: "not_set_up" | "company_only";
  breakdown?: TileBreakdown[];
}

export interface Section { key: SectionKey; title: string; tiles: Tile[]; notes?: string[] }

export interface TowerContext {
  /** Company calendar date today (UTC midnight). */
  on: Date;
  /** Current instant (SLA and device checks). */
  now: Date;
  /** Plants in view: null = the whole company (employees without a plant included). */
  plantIds: string[] | null;
  /** The plant chosen in the filter, if any (plant-less contractor licences are then left out). */
  plantFilter?: string | null;
}

export type TowerSession = { sub: string; role: Role; companyId: string; employeeId?: string | null };
type Db = PrismaClient;

export const SECTION_KEYS = ["workforce", "attendance", "approvals", "payroll", "compliance", "talent", "safety"] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];
export const isSectionKey = (value: unknown): value is SectionKey => typeof value === "string" && (SECTION_KEYS as readonly string[]).includes(value);

export const SECTION_TITLES: Record<SectionKey, string> = {
  workforce: "Workforce",
  attendance: "Attendance today",
  approvals: "Approvals",
  payroll: "Payroll & statutory",
  compliance: "Compliance & expiries",
  talent: "Talent",
  safety: "Safety",
};

/**
 * Permissions that open each section (any one at PLANT scope or wider).
 * null = `controltower.view` alone (approvals and safety have no view
 * permission of their own).
 */
export const SECTION_GATES: Record<SectionKey, Permission[] | null> = {
  workforce: ["employees.view"],
  attendance: ["attendance.view"],
  approvals: null,
  payroll: ["payroll.run", "payroll.approve", "payroll.pay", "payroll.hold", "compliance.filings.manage"],
  compliance: ["alerts.view", "training.view", "training.manage", "contractors.manage", "contractors.compliance"],
  talent: ["recruitment.view", "recruitment.manage", "performance.review", "performance.calibrate", "disciplinary.view", "assets.view", "assets.manage"],
  safety: null,
};

// ---------------------------------------------------------------- tone rules (pure)

/** "action" from `action`, "watch" from `watch`, else "ok". Omitted thresholds never trigger. */
export function countTone(value: number, thresholds: { watch?: number; action?: number }): Tone {
  if (thresholds.action != null && value >= thresholds.action) return "action";
  if (thresholds.watch != null && value >= thresholds.watch) return "watch";
  return "ok";
}

const TONE_RANK: Record<Tone, number> = { info: 0, ok: 1, watch: 2, action: 3 };
/** The most severe tone of a list (ok for an empty list). */
export function worstTone(tones: Tone[]): Tone {
  return tones.reduce<Tone>((worst, tone) => (TONE_RANK[tone] > TONE_RANK[worst] ? tone : worst), "ok");
}

/** Oldest pending approval: watch from 3 days, action from 7 days. */
export const AGE_WATCH_DAYS = 3;
export const AGE_ACTION_DAYS = 7;
export function ageTone(days: number | null): Tone {
  return days == null ? "ok" : countTone(days, { watch: AGE_WATCH_DAYS, action: AGE_ACTION_DAYS });
}

/** Last month's attendance lock of one plant: locked ok, in progress watch, not started action. */
export function lockTone(status: AttendancePeriodStatus | null): Tone {
  if (status === "LOCKED") return "ok";
  if (!status || status === "OPEN") return "action";
  return "watch";
}

export type RunLike = { status: PayrollStatus; approvedAt: Date | null; paidAt: Date | null } | null;

/** Last month's payroll: approved or paid ok, calculated or processing watch, not run / draft / failed action. */
export function payrollTone(run: RunLike): Tone {
  if (!run) return "action";
  if (run.paidAt || run.approvedAt || run.status === "LOCKED") return "ok";
  if (run.status === "COMPLETED" || run.status === "PROCESSING") return "watch";
  return "action";
}

export function payrollLabel(run: RunLike): string {
  if (!run) return "Not run";
  if (run.paidAt) return "Paid";
  if (run.approvedAt || run.status === "LOCKED") return "Approved";
  switch (run.status) {
    case "COMPLETED": return "Calculated, awaiting approval";
    case "PROCESSING": return "Processing";
    case "FAILED": return "Failed";
    default: return "Draft";
  }
}

/** PF and ESI for a month are due by this day of the next month. */
export const RETURN_DUE_DAY = 15;

export function returnDueDate(period: string): Date {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, RETURN_DUE_DAY));
}

/**
 * One expected return of a month: filed or paid ok; PF ECR / ESI still open
 * after their due date (the 15th of the next month) action; anything else
 * open watch (PT due dates differ by state, so PT is never escalated here).
 */
export function returnTone(kind: FilingKind, status: FilingStatus | null, on: Date, period: string): Tone {
  if (status === "FILED" || status === "PAID") return "ok";
  if ((kind === "PF_ECR" || kind === "ESI_RETURN") && on.getTime() > returnDueDate(period).getTime()) return "action";
  return "watch";
}

/** Expired items action, items due soon watch. */
export function expiryTone(expired: number, due: number): Tone {
  if (expired > 0) return "action";
  return due > 0 ? "watch" : "ok";
}

/** Open safety incidents: any HIGH or CRITICAL action, any other open watch. */
export function incidentTone(bySeverity: Partial<Record<string, number>>): Tone {
  if ((bySeverity.CRITICAL ?? 0) + (bySeverity.HIGH ?? 0) > 0) return "action";
  return Object.values(bySeverity).some((n) => (n ?? 0) > 0) ? "watch" : "ok";
}

// ---------------------------------------------------------------- helpers

const RANK: Record<PermissionScope, number> = { NONE: 0, OWN: 1, TEAM: 2, PLANT: 3, COMPANY: 4 };
const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const monthOf = (date: Date) => date.toISOString().slice(0, 7);
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
const iso = (date: Date) => date.toISOString().slice(0, 10);

/** Intersection of plant lists; null means "all". */
export function intersectPlants(a: string[] | null, b: string[] | null): string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  const keep = new Set(b);
  return a.filter((id) => keep.has(id));
}

async function bestScope(session: TowerSession, permissions: Permission[]): Promise<PermissionScope> {
  let best: PermissionScope = "NONE";
  for (const permission of permissions) {
    const scope = await permissionScope(session, permission);
    if (RANK[scope] > RANK[best]) best = scope;
  }
  return best;
}

/**
 * Plants a module permission opens inside the tower view, or null when the
 * session lacks the permission at PLANT scope or wider (or no plant remains).
 */
async function access(session: TowerSession, permissions: Permission[], ctx: TowerContext): Promise<{ plantIds: string[] | null } | null> {
  const scope = await bestScope(session, permissions);
  if (!scopeAtLeast(scope, "PLANT")) return null;
  const plantIds = intersectPlants(ctx.plantIds, await managedPlantIds(session, scope));
  return plantIds && plantIds.length === 0 ? null : { plantIds };
}

/** Whether the session passes a section's permission gate (data checks aside). */
export async function sectionAllowed(session: TowerSession, key: SectionKey, ctx: TowerContext): Promise<boolean> {
  const gate = SECTION_GATES[key];
  return gate === null ? true : (await access(session, gate, ctx)) !== null;
}

/** `column IN (...)`, or FALSE for an empty list (MySQL has no `= ANY(array)`). */
const sqlIn = (column: Prisma.Sql, values: string[]) => (values.length ? Prisma.sql`${column} IN (${Prisma.join(values)})` : Prisma.sql`FALSE`);
const employeeIn = (plantIds: string[] | null): Prisma.EmployeeWhereInput => (plantIds ? { locationId: { in: plantIds } } : {});
const locationIn = (plantIds: string[] | null) => (plantIds ? { locationId: { in: plantIds } } : {});

/** Employees on the rolls on `on`: not exited, joined by then, not past their leaving date. */
function onRollWhere(companyId: string, on: Date, plantIds: string[] | null): Prisma.EmployeeWhereInput {
  return {
    companyId, ...employeeIn(plantIds), status: { not: "EXITED" },
    dateOfJoining: { lt: addCalendarDays(on, 1) },
    OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: on } }],
  };
}

async function plantNames(db: Db, companyId: string): Promise<Map<string, string>> {
  const rows = await db.location.findMany({ where: { companyId }, select: { id: true, name: true } });
  return new Map(rows.map((row) => [row.id, row.name]));
}

const scopeNote = (plantIds: string[] | null) => (plantIds ? "Figures cover the selected plant(s) only; people without a plant are not included." : undefined);

function notSetUp(key: string, label: string, definition: string, href: string | null): Tile {
  return { key, label, value: null, tone: "info", definition, href, state: "not_set_up" };
}
function companyOnly(key: string, label: string, definition: string, href: string | null): Tile {
  return { key, label, value: null, tone: "info", definition, href, state: "company_only" };
}

const sum = (rows: { _count: { _all: number } }[]) => rows.reduce((n, row) => n + row._count._all, 0);

// ---------------------------------------------------------------- workforce

const SEPARATION_STAGE_LABELS: Record<string, string> = { REQUESTED: "Awaiting decision", NOTICE: "Serving notice" };

export async function workforceSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const a = await access(session, ["employees.view"], ctx);
  if (!a) return null;
  const { companyId } = session;
  const month = monthOf(ctx.on);
  const from = monthStart(month);
  const to = monthStart(shiftMonth(month, 1));
  const people: Prisma.EmployeeWhereInput = { companyId, ...employeeIn(a.plantIds) };

  const [byPlant, joiners, leavers, names] = await Promise.all([
    db.employee.groupBy({ by: ["locationId"], where: onRollWhere(companyId, ctx.on, a.plantIds), _count: { _all: true } }),
    db.employee.count({ where: { ...people, dateOfJoining: { gte: from, lt: to } } }),
    db.employee.count({ where: { ...people, dateOfLeaving: { gte: from, lt: to } } }),
    plantNames(db, companyId),
  ]);
  const tiles: Tile[] = [
    {
      key: "headcount", label: "Headcount on roll", value: sum(byPlant), tone: "info", href: "/employees",
      definition: "Employees not exited, joined on or before today and not past their leaving date (active, on leave or suspended), by plant.",
      breakdown: byPlant
        .map((row) => ({ label: row.locationId ? names.get(row.locationId) ?? "Plant" : "No plant set", value: row._count._all }))
        .sort((x, y) => Number(y.value) - Number(x.value)),
    },
    {
      key: "joiners", label: `Joiners in ${monthLabel(month)}`, value: joiners, tone: "info", href: "/employees",
      definition: `Employees whose date of joining falls in ${monthLabel(month)}, including joining dates later this month.`,
    },
    {
      key: "leavers", label: `Leavers in ${monthLabel(month)}`, value: leavers, tone: "info", href: "/employees",
      definition: `Employees whose leaving date (last working day) falls in ${monthLabel(month)}.`,
    },
  ];

  const s = await access(session, ["separations.view"], ctx);
  if (s) {
    const stages = await db.separation.groupBy({
      by: ["stage"], where: { companyId, stage: { in: ["REQUESTED", "NOTICE"] }, employee: { companyId, ...employeeIn(s.plantIds) } }, _count: { _all: true },
    });
    const requested = stages.find((row) => row.stage === "REQUESTED")?._count._all ?? 0;
    tiles.push({
      key: "separations", label: "Open separations", value: sum(stages), tone: requested > 0 ? "watch" : "info", href: "/separations",
      definition: "Separations requested and not yet decided, or decided and serving notice (stages Requested and Notice). Watch while any await a decision.",
      breakdown: (["REQUESTED", "NOTICE"] as const).map((stage) => ({ label: SEPARATION_STAGE_LABELS[stage], value: stages.find((row) => row.stage === stage)?._count._all ?? 0 })),
    });
  }

  const c = await access(session, ["contractors.manage", "contractors.compliance"], ctx);
  if (c) {
    if (!(await moduleEnabled(companyId, "contractors"))) {
      tiles.push(notSetUp("contractLabour", "Contract labour on roll", "The labour providers module is not enabled for this organization.", null));
    } else {
      const workers = await db.contractorWorker.count({
        where: {
          contractor: { companyId }, date: monthStart(month), isActive: true,
          ...(c.plantIds
            ? { employee: { companyId, locationId: { in: c.plantIds }, OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: ctx.on } }] } }
            : { OR: [{ employeeId: null }, { employee: { companyId, OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: ctx.on } }] } }] }),
        },
      });
      tiles.push({
        key: "contractLabour", label: "Contract labour on roll", value: workers, tone: "info", href: "/contractors",
        definition: `Active workers on the labour providers' ${monthLabel(month)} roster who have not left${c.plantIds ? ", at the selected plants (through the worker's employee record)" : ""}.`,
      });
    }
  }
  return { key: "workforce", title: SECTION_TITLES.workforce, tiles, notes: [scopeNote(a.plantIds)].filter((n): n is string => !!n) };
}

// ---------------------------------------------------------------- attendance

export async function attendanceSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const a = await access(session, ["attendance.view"], ctx);
  if (!a) return null;
  const { companyId } = session;
  const { on, now } = ctx;
  const yesterday = addCalendarDays(on, -1);
  const lastMonth = shiftMonth(monthOf(on), -1);
  const scoped = a.plantIds ? { employee: { companyId, locationId: { in: a.plantIds } } } : {};

  const [statuses, noPunch, incomplete, holiday, devices, periods, plants] = await Promise.all([
    db.attendanceRecord.groupBy({ by: ["status"], where: { companyId, date: on, ...scoped }, _count: { _all: true } }),
    db.employee.count({ where: { ...onRollWhere(companyId, on, a.plantIds), attendance: { none: { date: on } } } }),
    db.attendanceRecord.count({ where: { companyId, date: yesterday, ...scoped, OR: [{ checkInAt: { not: null }, checkOutAt: null }, { checkInAt: null, checkOutAt: { not: null } }] } }),
    holidayOn(companyId, on, null, db),
    db.punchDevice.findMany({
      where: { companyId, isActive: true, ...locationIn(a.plantIds) },
      select: { id: true, label: true, locationId: true, isActive: true, heartbeatIntervalMin: true, lastHeartbeatAt: true, lastSeenAt: true },
    }),
    db.attendancePeriod.findMany({ where: { companyId, month: lastMonth }, select: { locationId: true, status: true } }),
    db.location.findMany({ where: { companyId, isActive: true, ...(a.plantIds ? { id: { in: a.plantIds } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const count = (...keys: string[]) => statuses.filter((row) => keys.includes(row.status)).reduce((n, row) => n + row._count._all, 0);

  const tiles: Tile[] = [
    { key: "present", label: "Present", value: count("PRESENT", "LATE", "HALF_DAY"), tone: "info", href: "/attendance", definition: "Attendance records for today marked present, late or half day." },
    { key: "late", label: "Late", value: count("LATE"), tone: "info", href: "/attendance", definition: "Attendance records for today marked late (after the shift start plus grace)." },
    { key: "onLeave", label: "On leave", value: count("ON_LEAVE"), tone: "info", href: "/leave", definition: "Attendance records for today marked on leave (approved leave)." },
    { key: "absent", label: "Absent (marked)", value: count("ABSENT"), tone: "info", href: "/attendance", definition: "Attendance records for today marked absent. People with no punch yet are counted under \"No punch today\", because their shift may not have started." },
    {
      key: "noPunch", label: "No punch today", value: noPunch, tone: holiday ? "info" : countTone(noPunch, { watch: 1 }), href: "/attendance",
      definition: "Employees on the rolls with no attendance record today: not yet arrived, absent, on a week-off, or a missed punch. Expected on holidays and week-offs.",
    },
    {
      key: "incompletePunches", label: "Incomplete punches yesterday", value: incomplete, tone: countTone(incomplete, { watch: 1 }), href: "/attendance",
      definition: `Attendance records for ${iso(yesterday)} with an IN and no OUT, or an OUT and no IN. They must be corrected before the month can be locked.`,
    },
  ];

  if (!devices.length) {
    tiles.push(notSetUp("offlineDevices", "Attendance devices not reporting", "No active face phone, kiosk or punch machine is registered for these plants.", "/attendance/devices"));
  } else {
    const ids = devices.map((d) => d.id);
    const last = await db.punchLog.groupBy({ by: ["deviceId"], where: { companyId, deviceId: { in: ids } }, _max: { receivedAt: true } });
    const lastPunch = new Map(last.map((row) => [row.deviceId, row._max.receivedAt]));
    const down = devices.filter((d) => deviceHealth(d, lastPunch.get(d.id) ?? null, now).status !== "online");
    const names = new Map(plants.map((p) => [p.id, p.name]));
    const byPlant = new Map<string | null, { down: number; total: number }>();
    for (const device of devices) {
      const entry = byPlant.get(device.locationId) ?? { down: 0, total: 0 };
      entry.total++;
      if (down.includes(device)) entry.down++;
      byPlant.set(device.locationId, entry);
    }
    const plantsDown = [...byPlant.values()].filter((entry) => entry.down > 0).length;
    tiles.push({
      key: "offlineDevices", label: "Plants with machines not reporting", value: plantsDown, tone: countTone(down.length, { action: 1 }), href: "/attendance/devices",
      definition: "Plants with at least one active punch machine or kiosk that sent no heartbeat, punch or request within twice its heartbeat interval (or never connected).",
      breakdown: [...byPlant.entries()].map(([id, entry]) => ({
        label: id ? names.get(id) ?? "Plant" : "No plant set", value: `${entry.down} of ${entry.total} not reporting`, tone: entry.down ? "action" as const : "ok" as const,
      })),
    });
  }

  const companyPeriod = periods.find((p) => p.locationId === null) ?? null;
  const rows: { label: string; status: AttendancePeriodStatus | null }[] = companyPeriod || !plants.length
    ? (plants.length ? plants.map((p) => ({ label: p.name, status: companyPeriod?.status ?? null })) : [{ label: "Whole company", status: companyPeriod?.status ?? null }])
    : plants.map((p) => ({ label: p.name, status: periods.find((period) => period.locationId === p.id)?.status ?? null }));
  const unlocked = rows.filter((row) => row.status !== "LOCKED").length;
  tiles.push({
    key: "lock", label: `Not locked for ${monthLabel(lastMonth)}`, value: unlocked, unit: `of ${rows.length}`, tone: worstTone(rows.map((row) => lockTone(row.status))), href: `/attendance/lock?month=${lastMonth}`,
    definition: `Plants whose ${monthLabel(lastMonth)} attendance is not locked yet (a company-wide lock covers every plant). Not started is action, prepared / verified / lock requested is watch.`,
    breakdown: rows.map((row) => ({ label: row.label, value: row.status ? PERIOD_STATUS_LABELS[row.status] : "Not started", tone: lockTone(row.status) })),
  });

  const notes = [holiday ? `Today is a holiday (${holiday.name}).` : null, scopeNote(a.plantIds)].filter((n): n is string => !!n);
  return { key: "attendance", title: SECTION_TITLES.attendance, tiles, notes };
}

// ---------------------------------------------------------------- approvals

export async function approvalsSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const { companyId } = session;
  const plantIds = ctx.plantIds;
  // Disciplinary approvals are counted only for viewers of disciplinary cases.
  const disciplinary = await access(session, ["disciplinary.view"], ctx);
  const where: Prisma.ApprovalRequestWhereInput = {
    companyId, status: "PENDING", ...locationIn(plantIds),
    ...(disciplinary ? {} : { module: { not: "DISCIPLINARY_ACTION" } }),
  };
  const [byModule, overdue, oldest] = await Promise.all([
    db.approvalRequest.groupBy({ by: ["module"], where, _count: { _all: true } }),
    db.approvalRequest.count({ where: { ...where, dueAt: { lt: ctx.now } } }),
    db.approvalRequest.aggregate({ where, _min: { createdAt: true } }),
  ]);
  const pending = sum(byModule);
  const oldestAt = oldest._min.createdAt;
  const ageDays = oldestAt ? Math.floor((ctx.now.getTime() - oldestAt.getTime()) / DAY_MS) : null;
  const tiles: Tile[] = [
    {
      key: "pending", label: "Pending approvals", value: pending, tone: countTone(pending, { watch: 1 }), href: "/approvals",
      definition: "Approval requests waiting for a decision at any level, by module (offers, increments, separations, holds, locks...).",
      breakdown: byModule.map((row) => ({ label: approvalModuleLabel(row.module), value: row._count._all })).sort((x, y) => Number(y.value) - Number(x.value)),
    },
    {
      key: "overdue", label: "Overdue approvals", value: overdue, tone: countTone(overdue, { action: 1 }), href: "/approvals",
      definition: "Pending approval requests whose current step is past its SLA (due time set from the policy step's SLA hours). Steps without an SLA are never overdue.",
    },
    {
      key: "oldest", label: "Oldest pending", value: ageDays, unit: ageDays == null ? undefined : ageDays === 1 ? "day" : "days", tone: ageTone(ageDays), href: "/approvals",
      definition: `Age in whole days of the oldest pending approval request. Watch from ${AGE_WATCH_DAYS} days, action from ${AGE_ACTION_DAYS} days.`,
    },
  ];
  const notes = [plantIds ? "Requests are counted by the plant of the employee concerned (or the requester); requests without a plant are left out." : null].filter((n): n is string => !!n);
  return { key: "approvals", title: SECTION_TITLES.approvals, tiles, notes };
}

// ---------------------------------------------------------------- payroll & statutory

const RETURN_LABELS: Record<string, string> = { PF_ECR: "PF ECR", ESI_RETURN: "ESI return", PT_RETURN: "PT return" };
const RETURN_STATUS_LABELS: Record<string, string> = { GENERATED: "Generated, not filed", FILED: "Filed, challan not recorded", PAID: "Challan recorded" };

export async function payrollSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const [run, hold, filings, pay] = await Promise.all([
    access(session, ["payroll.run", "payroll.approve", "payroll.pay"], ctx),
    access(session, ["payroll.hold"], ctx),
    access(session, ["compliance.filings.manage"], ctx),
    access(session, ["employees.pay.view"], ctx),
  ]);
  if (!run && !hold && !filings) return null;
  const { companyId } = session;
  const last = shiftMonth(monthOf(ctx.on), -1);
  const tiles: Tile[] = [];
  const notes: string[] = [];

  const payrollRun = run || filings
    ? await db.payrollRun.findUnique({ where: { companyId_month: { companyId, month: last } }, select: { id: true, status: true, approvedAt: true, paidAt: true } })
    : null;
  if (run) {
    tiles.push({
      key: "payrollRun", label: `Payroll ${monthLabel(last)}`, value: payrollLabel(payrollRun), tone: payrollTone(payrollRun), href: "/payroll",
      definition: `Status of the company-wide payroll run for ${monthLabel(last)}: approved or paid is ok, calculated or processing is watch, not run / draft / failed is action.`,
    });
    if (pay) {
      const plantIds = intersectPlants(run.plantIds, pay.plantIds);
      if (payrollRun && (payrollRun.status === "COMPLETED" || payrollRun.status === "LOCKED")) {
        const [totals, company] = await Promise.all([
          db.payslip.aggregate({ where: { payrollRunId: payrollRun.id, employee: { companyId, ...employeeIn(plantIds) } }, _sum: { netPay: true }, _count: { _all: true } }),
          db.company.findUnique({ where: { id: companyId }, select: { currency: true } }),
        ]);
        tiles.push({
          key: "netPay", label: `Net pay ${monthLabel(last)}`, value: Math.round(Number(totals._sum.netPay ?? 0) * 100) / 100, unit: company?.currency ?? "INR", tone: "info", href: "/payroll",
          definition: `Sum of net pay on the ${monthLabel(last)} payslips (${totals._count._all} payslips)${plantIds ? " of employees at the selected plants" : ""}. Includes held salaries.`,
        });
      } else {
        tiles.push({
          key: "netPay", label: `Net pay ${monthLabel(last)}`, value: null, tone: "info", href: "/payroll",
          definition: `Sum of net pay on the ${monthLabel(last)} payslips. Not available until payroll for the month is calculated.`,
        });
      }
    }
  }

  if (hold) {
    const holds = await db.salaryHold.groupBy({
      by: ["status"], where: { companyId, status: { in: ["PENDING", "HELD", "RELEASE_PENDING"] }, employee: { companyId, ...employeeIn(hold.plantIds) } }, _count: { _all: true },
    });
    const n = (status: string) => holds.find((row) => row.status === status)?._count._all ?? 0;
    const held = n("HELD") + n("RELEASE_PENDING");
    tiles.push({
      key: "heldSalaries", label: "Salaries on hold", value: held, tone: countTone(held + n("PENDING"), { watch: 1 }), href: "/payroll/holds",
      definition: "Salary holds in force (held, or held with a release awaiting approval), any month. Holds awaiting approval are listed separately.",
      breakdown: [
        { label: "Held", value: n("HELD") },
        { label: "Release awaiting approval", value: n("RELEASE_PENDING") },
        { label: "Hold awaiting approval", value: n("PENDING") },
      ],
    });
  }

  if (filings) {
    const lastDay = new Date(monthStart(shiftMonth(last, 1)).getTime() - DAY_MS);
    const [rules, locations, current] = await Promise.all([
      db.statutoryRule.findMany({
        where: { companyId, status: "PUBLISHED", kind: { in: ["PF", "ESI", "PT"] }, effectiveFrom: { lte: lastDay }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: lastDay } }] },
        select: { kind: true, state: true },
      }),
      db.location.findMany({ where: { companyId }, select: { id: true, state: true, pfEstablishmentCode: true, esiEmployerCode: true } }),
      db.statutoryFiling.findMany({ where: { companyId, period: last, status: { not: "SUPERSEDED" }, kind: { in: ["PF_ECR", "ESI_RETURN", "PT_RETURN"] } }, select: { kind: true, state: true, status: true } }),
    ]);
    const href = `/compliance/filings`;
    if (!rules.length) {
      tiles.push(notSetUp("returns", `Returns for ${monthLabel(last)}`, `No PF, ESI or PT rule is published for ${monthLabel(last)}, so no return is expected. Publish the statutory rules first.`, "/compliance"));
    } else {
      const plantIds = filings.plantIds;
      // A state's PT return belongs to a restricted viewer only when every plant of the company in that state is theirs.
      const stateOf = (state: string | null) => (state ? normalizeStateCode(state) : null);
      const covered = new Map<string, boolean>();
      for (const location of locations) {
        const state = stateOf(location.state);
        if (!state) continue;
        covered.set(state, (covered.get(state) ?? true) && (!plantIds || plantIds.includes(location.id)));
      }
      const states = [...covered.entries()].filter(([, ok]) => ok).map(([state]) => state).sort();
      // `establishments`: a restricted view's PF / ESI items, limited to the establishments in view.
      const expected: { kind: FilingKind; state: string | null; establishments?: Set<string> }[] = [];
      let companyWideHidden = false;
      for (const [rule, kind] of [["PF", "PF_ECR"], ["ESI", "ESI_RETURN"]] as const) {
        if (!rules.some((r) => r.kind === rule)) continue;
        if (!plantIds) { expected.push({ kind, state: null }); continue; }
        // A restricted view (plant filter or plant-limited viewer) sees PF / ESI only when the company files
        // them per establishment this month (no whole-company return, at least one establishment return), and
        // then only the establishments whose every plant is in view.
        const filesPerEstablishment = !current.some((f) => f.kind === kind && f.state === null)
          && current.some((f) => f.kind === kind && !!parseFilingScope(f.state).establishment);
        const inView = filesPerEstablishment ? establishmentsInView(locations, kind, plantIds) : new Set<string>();
        if (inView.size) expected.push({ kind, state: null, establishments: inView });
        else companyWideHidden = true;
      }
      for (const state of states) {
        if (rules.some((r) => r.kind === "PT" && (r.state === null || stateOf(r.state) === state))) expected.push({ kind: "PT_RETURN", state });
      }
      const companyOnlyTile = () => companyOnly("returns", `Returns for ${monthLabel(last)}`, "PF and ESI returns filed for the whole company are shown only for the whole company; no state PT return or PF / ESI establishment falls entirely within the selected plants.", href);
      if (!expected.length) {
        tiles.push(companyOnlyTile());
      } else {
        // A company that files per establishment (state key "<state>#<code>", see filingScopeKey) is expected to
        // file one return per establishment its payroll for the month calls for, by the plant on each payslip.
        let monthSlips: Promise<FilingSlip[]> | null = null;
        const slipsOfMonth = () => (monthSlips ??= (async () => {
          if (!payrollRun || (payrollRun.status !== "COMPLETED" && payrollRun.status !== "LOCKED")) return [];
          const rows = await db.payslip.findMany({
            where: { payrollRunId: payrollRun.id, employee: { companyId } },
            select: {
              grossEarnings: true, otPay: true, lopDays: true, componentsJson: true, location: { select: PLANT_REGISTRATION_SELECT },
              employee: { select: { employeeCode: true, firstName: true, lastName: true, dateOfJoining: true, location: { select: PLANT_REGISTRATION_SELECT } } },
            },
          });
          return rows.map((r) => {
            const plant = payslipPlant(r);
            return toFilingSlip(r, { employeeCode: r.employee.employeeCode, name: `${r.employee.firstName} ${r.employee.lastName}`.trim(), dateOfJoining: r.employee.dateOfJoining, state: stateOf(plant?.state ?? null), plant });
          });
        })());
        const label = (kind: FilingKind, state: string | null, establishment?: string | null) => `${RETURN_LABELS[kind]}${state ? ` (${state})` : ""}${establishment ? `: ${establishment}` : ""}`;
        const items = (await Promise.all(expected.map(async (e) => {
          const inView = (key: string | null) => !e.establishments || e.establishments.has(parseFilingScope(key).establishment ?? "");
          const filing = e.establishments ? null : current.find((f) => f.kind === e.kind && (f.state ?? null) === e.state) ?? null;
          const parts = filing ? [] : current.filter((f) => {
            const scope = parseFilingScope(f.state);
            return f.kind === e.kind && !!scope.establishment && stateOf(scope.state) === e.state && inView(f.state);
          });
          if (!parts.length && !e.establishments) {
            const status = filing?.status ?? null;
            return [{ ...e, status, tone: returnTone(e.kind, status, ctx.on, last), label: label(e.kind, e.state) }];
          }
          // Filed per establishment: every expected establishment is an item; one without a return is not generated.
          const kind = e.kind as GeneratedFilingKind;
          const slips = (await slipsOfMonth()).filter((s) => (!e.state || stateOf(slipState(s)) === e.state)
            && (!e.establishments || (!!s.employee.plant && !!plantIds?.includes(s.employee.plant.id))));
          const keys = new Set([...expectedEstablishmentKeys(slips, kind), ...parts.map((f) => f.state!)].filter(inView));
          const uncoded = slips.filter((s) => (kind === "PT_RETURN" || liableForReturn(s, kind)) && !establishmentOf(s, kind)).length;
          if (uncoded) notes.push(`${label(e.kind, e.state)}: ${uncoded} employee(s) on the ${monthLabel(last)} payroll are at plants with no ${ESTABLISHMENT_LABEL[kind]} and fall in no establishment's return.`);
          return [...keys].sort().map((key) => {
            const status = parts.find((f) => f.state === key)?.status ?? null;
            return { ...e, status, tone: returnTone(e.kind, status, ctx.on, last), label: label(e.kind, e.state, parseFilingScope(key).establishment) };
          });
        }))).flat();
        const open = items.filter((i) => i.status !== "FILED" && i.status !== "PAID");
        const unpaid = items.filter((i) => i.status !== "PAID");
        if (!items.length) tiles.push(companyOnlyTile());
        else tiles.push({
          key: "returns", label: `Returns not filed for ${monthLabel(last)}`, value: open.length, unit: `of ${items.length}`, tone: worstTone(items.map((i) => i.tone)), href,
          definition: `Returns expected for ${monthLabel(last)} (PF ECR and ESI when their rule is published; PT for each plant state with a published PT rule) that are not marked filed. A return filed per establishment counts once per establishment on the month's payroll (by the plant on the payslip); an establishment without a return is not generated. PF and ESI are due by the ${RETURN_DUE_DAY}th of the next month and are action after that.`,
          breakdown: items.map((i) => ({ label: i.label, value: i.status ? RETURN_STATUS_LABELS[i.status] ?? i.status : "Not generated", tone: i.tone })),
        });
        if (items.length) tiles.push({
          key: "challans", label: `Challans recorded for ${monthLabel(last)}`, value: items.length - unpaid.length, unit: `of ${items.length}`,
          tone: unpaid.length ? worstTone(unpaid.map((i) => (i.tone === "ok" ? "watch" : i.tone))) : "ok", href,
          definition: `Expected ${monthLabel(last)} returns whose payment challan (reference, date, amount) has been recorded.`,
        });
        if (!payrollRun || payrollRun.status !== "LOCKED") notes.push(`Returns are generated from approved payroll; payroll for ${monthLabel(last)} is not approved yet.`);
      }
      if (companyWideHidden) notes.push("PF and ESI returns filed for the whole company (or for an establishment that also covers plants outside the selection) are shown only for the whole company.");
    }
  }
  return { key: "payroll", title: SECTION_TITLES.payroll, tiles, notes };
}

/**
 * PF / ESI establishment codes (normalised) whose every plant is in `plantIds`:
 * an establishment shared with a plant outside the view is not shown there.
 */
export function establishmentsInView(
  locations: { id: string; pfEstablishmentCode?: string | null; esiEmployerCode?: string | null }[],
  kind: "PF_ECR" | "ESI_RETURN",
  plantIds: string[],
): Set<string> {
  const covered = new Map<string, boolean>();
  for (const location of locations) {
    const code = normalizeEstablishmentCode(kind === "PF_ECR" ? location.pfEstablishmentCode : location.esiEmployerCode);
    if (code) covered.set(code, (covered.get(code) ?? true) && plantIds.includes(location.id));
  }
  return new Set([...covered.entries()].filter(([, ok]) => ok).map(([code]) => code));
}

// ---------------------------------------------------------------- compliance & expiries

export async function complianceSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const [alerts, training, contractors] = await Promise.all([
    access(session, ["alerts.view"], ctx),
    access(session, ["training.view", "training.manage"], ctx),
    access(session, ["contractors.manage", "contractors.compliance"], ctx),
  ]);
  if (!alerts && !training && !contractors) return null;
  const { companyId } = session;
  const { on } = ctx;
  const tiles: Tile[] = [];
  const notes: string[] = [];
  const contractorsOn = await moduleEnabled(companyId, "contractors");

  if (alerts) {
    const kinds: ExpiryKind[] = EXPIRY_KINDS.filter((kind) => kind !== "CONTRACTOR_LICENCE" || contractorsOn);
    const policy = await companyAlertPolicy(db, companyId);
    let items = await collectExpiries(db, companyId, { on, policy, scope: { employeeWhere: { companyId, ...employeeIn(alerts.plantIds) }, plantIds: alerts.plantIds, kinds } });
    if (ctx.plantFilter) items = items.filter((i) => i.kind !== "CONTRACTOR_LICENCE" || i.locationId === ctx.plantFilter);
    const expired = items.filter((i) => i.status === "EXPIRED");
    const due = items.filter((i) => i.status === "DUE");
    const byKind = (list: typeof items) => kinds.map((kind) => ({ label: EXPIRY_KIND_LABELS[kind], value: list.filter((i) => i.kind === kind).length }));
    const leads = `documents ${policy.documents}, certificates ${policy.certificates}, skills ${policy.skills}${contractorsOn ? `, contractor licences ${policy.licences}` : ""} days`;
    tiles.push({
      key: "expired", label: "Expired", value: expired.length, tone: expiryTone(expired.length, 0), href: "/alerts",
      definition: `Employee documents, current training certificates and skill certifications${contractorsOn ? " and active labour providers' licences" : ""} past their expiry date (exited employees and replaced documents left out).`,
      breakdown: byKind(expired),
    });
    tiles.push({
      key: "expiring", label: "Expiring soon", value: due.length, tone: expiryTone(0, due.length), href: "/alerts",
      definition: `The same items expiring within the company's alert lead times (${leads}).`,
      breakdown: byKind(due),
    });
    const factories = await db.location.findMany({
      where: { companyId, isActive: true, factoryLicenceValidTo: { not: null }, ...(alerts.plantIds ? { id: { in: alerts.plantIds } } : {}) },
      select: { name: true, factoryLicenceValidTo: true }, orderBy: { name: "asc" },
    });
    if (!factories.length) {
      tiles.push(notSetUp("factoryLicences", "Factory licences", "No plant in view has a factory licence validity date in the plant master.", "/settings/plants"));
    } else {
      const states = factories.map((f) => ({ name: f.name, validTo: f.factoryLicenceValidTo!, ...expiryStatus(f.factoryLicenceValidTo!, on, policy.licences) }));
      const exp = states.filter((s) => s.status === "EXPIRED").length;
      const soon = states.filter((s) => s.status === "DUE").length;
      tiles.push({
        key: "factoryLicences", label: "Factory licences expired or expiring", value: exp + soon, unit: `of ${states.length}`, tone: expiryTone(exp, soon), href: "/settings/plants",
        definition: `Plants whose factory licence (plant master) has expired or expires within ${policy.licences} days (the licence alert lead time).`,
        breakdown: states.map((s) => ({ label: s.name, value: s.status === "EXPIRED" ? `Expired ${iso(s.validTo)}` : `Valid to ${iso(s.validTo)}`, tone: expiryTone(s.status === "EXPIRED" ? 1 : 0, s.status === "DUE" ? 1 : 0) })),
      });
    }
  }

  if (training) {
    const programs = await db.trainingProgram.findMany({ where: { companyId, isMandatory: true, isActive: true }, select: { id: true, title: true, locationId: true }, orderBy: { title: "asc" } });
    const inView = programs.filter((p) => !training.plantIds || !p.locationId || training.plantIds.includes(p.locationId));
    if (!inView.length) {
      tiles.push(notSetUp("trainingGaps", "Mandatory training gaps", "No active mandatory training programme applies to these plants.", "/training?tab=compliance"));
    } else {
      const plants = training.plantIds;
      const [people, held] = await Promise.all([
        db.employee.groupBy({ by: ["locationId"], where: { companyId, status: { not: "EXITED" }, ...employeeIn(plants) }, _count: { _all: true } }),
        db.$queryRaw<{ programId: string; n: bigint }[]>`
          SELECT c.programId, COUNT(DISTINCT c.employeeId) AS n
          FROM TrainingCertificate c
          JOIN Employee e ON e.id = c.employeeId
          JOIN TrainingProgram p ON p.id = c.programId
          WHERE c.companyId = ${companyId} AND e.companyId = ${companyId} AND p.companyId = ${companyId}
            AND c.supersededAt IS NULL AND (c.expiresOn IS NULL OR c.expiresOn >= ${on})
            AND e.status <> 'EXITED' AND (p.locationId IS NULL OR p.locationId = e.locationId)
            AND ${sqlIn(Prisma.sql`c.programId`, inView.map((p) => p.id))}
            AND ${plants ? sqlIn(Prisma.sql`e.locationId`, plants) : Prisma.sql`TRUE`}
          GROUP BY c.programId`,
      ]);
      const total = sum(people);
      const atPlant = new Map(people.map((row) => [row.locationId, row._count._all]));
      const compliant = new Map(held.map((row) => [row.programId, Number(row.n)]));
      const rows = inView.map((p) => {
        const required = p.locationId ? atPlant.get(p.locationId) ?? 0 : total;
        return { title: p.title, gaps: Math.max(0, required - (compliant.get(p.id) ?? 0)), required };
      });
      const gaps = rows.reduce((n, row) => n + row.gaps, 0);
      tiles.push({
        key: "trainingGaps", label: "Mandatory training gaps", value: gaps, tone: countTone(gaps, { action: 1 }), href: "/training?tab=compliance",
        definition: "Employee-programme pairs where a mandatory programme applies (company-wide, or the employee's plant) and the employee holds no current, unexpired certificate.",
        breakdown: rows.filter((row) => row.required > 0).sort((x, y) => y.gaps - x.gaps).map((row) => ({ label: row.title, value: `${row.gaps} of ${row.required}`, tone: row.gaps ? "action" as const : "ok" as const })),
      });
    }
  }

  if (contractors) {
    if (!contractorsOn) {
      tiles.push(notSetUp("contractorCompliance", "Labour provider compliance", "The labour providers module is not enabled for this organization.", null));
    } else {
      const overview = await complianceOverview(db, companyId, on);
      const plants = contractors.plantIds;
      const ours = (locationId: string | null) => !plants || locationId === null || plants.includes(locationId);
      const breaches = overview.rows.reduce((n, row) => n + row.breaches.filter((b) => ours(b.locationId) && (!ctx.plantFilter || b.locationId === ctx.plantFilter)).length + row.unlicensed.filter((u) => !plants || (u.locationId !== null && plants.includes(u.locationId))).length, 0);
      const definitionStatus = "Labour providers by compliance status: action for an expired licence, a CLRA headcount breach, workers at a plant without a CLRA licence in force, or a missing PF/ESI challan; watch for a licence expiring within 30 days or a rejected challan.";
      if (plants) {
        tiles.push(companyOnly("contractorStatus", "Labour providers needing action", `${definitionStatus} Providers work across plants, so this is shown only for the whole company.`, "/contractors/compliance"));
      } else {
        const status = (s: string) => overview.rows.filter((row) => row.status === s).length;
        tiles.push({
          key: "contractorStatus", label: "Labour providers needing action", value: status("ACTION"), unit: `of ${overview.rows.length}`, tone: status("ACTION") ? "action" : status("WATCH") ? "watch" : "ok",
          href: "/contractors/compliance", definition: definitionStatus,
          breakdown: [{ label: "Action", value: status("ACTION"), tone: "action" }, { label: "Watch", value: status("WATCH"), tone: "watch" }, { label: "OK", value: status("OK"), tone: "ok" }],
        });
      }
      tiles.push({
        key: "headcountBreaches", label: "CLRA headcount breaches", value: breaches, tone: countTone(breaches, { action: 1 }), href: "/contractors/compliance",
        definition: `This month's deployed workers above a valid CLRA licence's maximum, plus plants with ${overview.clraThreshold} or more of a provider's workers and no CLRA licence in force.${plants ? " Company-wide licences are included for every plant." : ""}`,
      });
      if (plants) {
        tiles.push(companyOnly("missingChallans", "Missing PF/ESI challans", "Providers file one PF and one ESI challan per month for all their workers, so missing challans are shown only for the whole company.", "/contractors/compliance"));
      } else {
        const missing = overview.rows.reduce((n, row) => n + row.challanGaps.length, 0);
        tiles.push({
          key: "missingChallans", label: "Missing PF/ESI challans", value: missing, tone: countTone(missing, { action: 1 }), href: "/contractors/compliance",
          definition: `PF and ESI challans not submitted (or rejected) by providers for months with deployed workers whose due date (the 15th of the next month) has passed, over the last ${overview.checkedMonths.length} due months.`,
        });
      }
    }
  }
  const note = scopeNote(intersectPlants(alerts?.plantIds ?? null, training?.plantIds ?? null));
  if (note) notes.push(note);
  return { key: "compliance", title: SECTION_TITLES.compliance, tiles, notes };
}

// ---------------------------------------------------------------- talent

const PIPELINE: Stage[] = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER"];
const OPEN_CASES = ["OPEN", "SHOW_CAUSE", "ENQUIRY", "DECISION_PENDING", "APPEALED"] as const;
const CASE_LABELS: Record<string, string> = { OPEN: "Open", SHOW_CAUSE: "Show cause", ENQUIRY: "Enquiry", DECISION_PENDING: "Decision pending", APPEALED: "Appealed" };

export async function talentSection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const [recruitment, performance, disciplinary, assets] = await Promise.all([
    access(session, ["recruitment.view", "recruitment.manage"], ctx),
    access(session, ["performance.review", "performance.calibrate"], ctx),
    access(session, ["disciplinary.view"], ctx),
    access(session, ["assets.view", "assets.manage"], ctx),
  ]);
  if (!recruitment && !performance && !disciplinary && !assets) return null;
  const { companyId } = session;
  const tiles: Tile[] = [];

  if (recruitment) {
    const loc = locationIn(recruitment.plantIds);
    const [requisitions, approved, openings, candidates, offers, lapsed] = await Promise.all([
      db.jobRequisition.groupBy({ by: ["status"], where: { companyId, status: { in: ["PENDING", "APPROVED"] }, ...loc }, _count: { _all: true } }),
      db.jobRequisition.aggregate({ where: { companyId, status: "APPROVED", ...loc }, _sum: { headcount: true, filledCount: true } }),
      db.jobOpening.aggregate({ where: { companyId, isOpen: true, ...loc }, _sum: { openings: true }, _count: { _all: true } }),
      db.jobApplication.groupBy({ by: ["stage"], where: { stage: { in: PIPELINE }, opening: { companyId, isOpen: true, ...loc } }, _count: { _all: true } }),
      db.offer.groupBy({ by: ["status"], where: { companyId, status: { in: ["PENDING", "APPROVED", "SENT"] }, ...loc }, _count: { _all: true } }),
      db.offer.count({ where: { companyId, status: "SENT", expiresOn: { lt: ctx.on }, ...loc } }),
    ]);
    const req = (s: string) => requisitions.find((row) => row.status === s)?._count._all ?? 0;
    const offer = (s: string) => offers.find((row) => row.status === s)?._count._all ?? 0;
    const unfilled = Math.max(0, (approved._sum.headcount ?? 0) - (approved._sum.filledCount ?? 0));
    tiles.push({
      key: "requisitions", label: "Open requisitions", value: req("APPROVED"), tone: req("PENDING") ? "watch" : "info", href: "/recruitment",
      definition: "Approved manpower requisitions not yet filled or closed. Watch while requisitions await approval.",
      breakdown: [{ label: "Positions still to fill", value: unfilled }, { label: "Awaiting approval", value: req("PENDING") }],
    });
    tiles.push({
      key: "openings", label: "Open positions", value: openings._sum.openings ?? 0, tone: "info", href: "/recruitment",
      definition: `Positions on job openings that are open for applications (${openings._count._all} opening${openings._count._all === 1 ? "" : "s"}).`,
    });
    tiles.push({
      key: "candidates", label: "Candidates in pipeline", value: sum(candidates), tone: "info", href: "/recruitment",
      definition: "Candidates on open job openings who are not hired or rejected, by stage.",
      breakdown: PIPELINE.map((stage) => ({ label: STAGE_LABELS[stage], value: candidates.find((row) => row.stage === stage)?._count._all ?? 0 })),
    });
    const pendingOffers = offer("PENDING") + offer("APPROVED") + offer("SENT");
    tiles.push({
      key: "offers", label: "Offers pending", value: pendingOffers, tone: lapsed > 0 ? "action" : countTone(pendingOffers, { watch: 1 }), href: "/recruitment",
      definition: "Offers awaiting approval, approved but not sent, or sent and awaiting the candidate's answer. Action while a sent offer is past its expiry date with no answer.",
      breakdown: [
        { label: "Awaiting approval", value: offer("PENDING") }, { label: "Approved, not sent", value: offer("APPROVED") },
        { label: "Sent, awaiting answer", value: offer("SENT") }, { label: "Sent and past expiry", value: lapsed, tone: lapsed ? "action" : "ok" },
      ],
    });
  }

  if (performance) {
    const cycles = await db.appraisalCycle.findMany({ where: { companyId, status: { in: ["OPEN", "REVIEW", "CALIBRATION"] } }, select: { id: true, name: true, status: true }, orderBy: { periodTo: "desc" }, take: 3 });
    if (cycles.length) {
      const plants = performance.plantIds;
      const rows = await db.$queryRaw<{ cycleId: string; status: string; n: bigint }[]>`
        SELECT a.cycleId, a.status, COUNT(*) AS n
        FROM Appraisal a JOIN Employee e ON e.id = a.employeeId
        WHERE ${sqlIn(Prisma.sql`a.cycleId`, cycles.map((c) => c.id))} AND e.companyId = ${companyId}
          AND ${plants ? sqlIn(Prisma.sql`e.locationId`, plants) : Prisma.sql`TRUE`}
        GROUP BY a.cycleId, a.status`;
      for (const cycle of cycles) {
        const own = rows.filter((row) => row.cycleId === cycle.id).map((row) => ({ status: row.status, n: Number(row.n) }));
        const total = own.reduce((n, row) => n + row.n, 0);
        const final = own.find((row) => row.status === "APPROVED")?.n ?? 0;
        tiles.push({
          key: `appraisal:${cycle.id}`, label: `Appraisals final: ${cycle.name}`, value: total ? Math.round((final / total) * 100) : null, unit: total ? `% of ${total}` : undefined, tone: "info",
          href: `/performance/cycles/${cycle.id}`,
          definition: `Share of the cycle's appraisals (employees in view) that reached the final, approved rating. The cycle is ${cycle.status.toLowerCase()}.${total ? "" : " No appraisal has been started for employees in view."}`,
          breakdown: own.sort((x, y) => y.n - x.n).map((row) => ({ label: appraisalLabel(row.status), value: row.n })),
        });
      }
    }
  }

  if (disciplinary) {
    const cases = await db.disciplinaryCase.groupBy({ by: ["status"], where: { companyId, status: { in: [...OPEN_CASES] }, employee: { companyId, ...employeeIn(disciplinary.plantIds) } }, _count: { _all: true } });
    const open = sum(cases);
    tiles.push({
      key: "disciplinary", label: "Open disciplinary cases", value: open, tone: countTone(open, { watch: 1 }), href: "/disciplinary",
      definition: "Disciplinary cases not yet decided, closed or withdrawn (open, show cause, enquiry, decision pending, appealed).",
      breakdown: OPEN_CASES.map((status) => ({ label: CASE_LABELS[status], value: cases.find((row) => row.status === status)?._count._all ?? 0 })),
    });
  }

  if (assets) {
    const people = { companyId, ...employeeIn(assets.plantIds) };
    const [recoveries, unreturned] = await Promise.all([
      db.assetRecovery.groupBy({ by: ["status"], where: { companyId, status: { in: ["PENDING", "APPROVED"] }, employee: people }, _count: { _all: true } }),
      db.assetAssignment.count({ where: { returnedAt: null, employee: { ...people, status: "EXITED" } } }),
    ]);
    const r = (s: string) => recoveries.find((row) => row.status === s)?._count._all ?? 0;
    tiles.push({
      key: "assetRecoveries", label: "Asset recoveries open", value: r("PENDING") + r("APPROVED"), tone: countTone(r("PENDING") + r("APPROVED"), { watch: 1 }), href: "/assets",
      definition: "Proposed recoveries for lost, damaged or unreturned assets awaiting approval, or approved and not yet recovered or waived.",
      breakdown: [{ label: "Awaiting approval", value: r("PENDING") }, { label: "Approved, not recovered", value: r("APPROVED") }],
    });
    tiles.push({
      key: "unreturnedAssets", label: "Assets not returned by leavers", value: unreturned, tone: countTone(unreturned, { watch: 1 }), href: "/assets",
      definition: "Asset issues not marked returned whose employee has exited.",
    });
  }
  const plantList = [recruitment, performance, disciplinary, assets].find((x) => x)?.plantIds ?? null;
  const notes = plantList ? ["Figures cover the selected plant(s) only; requisitions, openings, offers and people without a plant are left out."] : [];
  return { key: "talent", title: SECTION_TITLES.talent, tiles, notes };
}

// ---------------------------------------------------------------- safety

const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;

/** Shown only when the company has safety incidents recorded for the plants in view. */
export async function safetySection(db: Db, session: TowerSession, ctx: TowerContext): Promise<Section | null> {
  const { companyId } = session;
  const where = { companyId, ...locationIn(ctx.plantIds) };
  if (!(await db.safetyIncident.count({ where }))) return null;
  const open = await db.safetyIncident.groupBy({ by: ["severity"], where: { ...where, status: { not: "CLOSED" } }, _count: { _all: true } });
  const bySeverity = Object.fromEntries(open.map((row) => [row.severity, row._count._all])) as Partial<Record<string, number>>;
  return {
    key: "safety", title: SECTION_TITLES.safety,
    tiles: [{
      key: "openIncidents", label: "Open safety incidents", value: sum(open), tone: incidentTone(bySeverity), href: "/safety",
      definition: "Safety incidents not closed (open or under investigation), by severity. Action while any high or critical incident is open.",
      breakdown: SEVERITIES.map((s) => ({ label: s.charAt(0) + s.slice(1).toLowerCase(), value: bySeverity[s] ?? 0 })),
    }],
    notes: ctx.plantIds ? ["Incidents without a plant are left out."] : [],
  };
}

// ---------------------------------------------------------------- registry

const BUILDERS: Record<SectionKey, (db: Db, session: TowerSession, ctx: TowerContext) => Promise<Section | null>> = {
  workforce: workforceSection,
  attendance: attendanceSection,
  approvals: approvalsSection,
  payroll: payrollSection,
  compliance: complianceSection,
  talent: talentSection,
  safety: safetySection,
};

/** One section for the session, or null when it is hidden (no permission, or no data for safety). */
export function buildSection(db: Db, session: TowerSession, key: SectionKey, ctx: TowerContext): Promise<Section | null> {
  return BUILDERS[key](db, session, ctx);
}
