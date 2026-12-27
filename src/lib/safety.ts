import { z } from "zod";
import type { IncidentSeverity, IncidentType, PermissionScope, Prisma, Role, SafetyIncident } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { permissionScope, scopeAtLeast } from "./permissions";
import { plantIdsFor, scopedEmployeeWhere } from "./plant-scope";
import { dateOnlySchema } from "./validation";
import { parseDateOnly, todayISO } from "./utils";
import { lockKey } from "./db-lock";

/**
 * Safety incident register: near misses, injuries, property damage and
 * hazards, with investigation, closure and (for reportable incidents) a
 * record that the authority was told.
 *
 * This module never produces a statutory form (e.g. Factories Act Form 18):
 * it only tracks whether a reportable incident was reported and the
 * reference the user typed in.
 *
 * Access:
 *   safety.incidents.report  – anyone may report (reporter = own employee)
 *   safety.incidents.view    – OWN: reported by / injuring / created by me;
 *                              TEAM: the same for me and my direct reports;
 *                              PLANT/COMPANY: incidents at my plants
 *   safety.incidents.manage  – investigate, edit, close, reopen, mark reported
 *                              for incidents at the plants the scope covers
 * The action owner always sees the incident they own.
 */

export const INCIDENT_TYPES = ["NEAR_MISS", "INJURY", "PROPERTY_DAMAGE", "HAZARD"] as const satisfies readonly IncidentType[];
export const INCIDENT_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const satisfies readonly IncidentSeverity[];
export const INCIDENT_STATUSES = ["OPEN", "INVESTIGATING", "CLOSED"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const INCIDENT_ACTIONS = ["investigate", "update", "close", "reopen", "mark-reported"] as const;
export type IncidentAction = (typeof INCIDENT_ACTIONS)[number];

export const TYPE_LABELS: Record<IncidentType, string> = { NEAR_MISS: "Near miss", INJURY: "Injury", PROPERTY_DAMAGE: "Property damage", HAZARD: "Hazard" };
export const SEVERITY_LABELS: Record<IncidentSeverity, string> = { LOW: "Low", MEDIUM: "Medium", HIGH: "High", CRITICAL: "Critical" };
export const STATUS_LABELS: Record<IncidentStatus, string> = { OPEN: "Open", INVESTIGATING: "Under investigation", CLOSED: "Closed" };

export const SAFETY_ENTITY = "SafetyIncident";
export const SAFETY_LINK = "/safety";
export const MAX_LOST_DAYS = 3650;
/** Clock skew tolerated when checking that an incident did not happen in the future. */
const SKEW_MS = 5 * 60_000;

export const isIncidentStatus = (value: unknown): value is IncidentStatus => typeof value === "string" && (INCIDENT_STATUSES as readonly string[]).includes(value);

// ---------------------------------------------------------------- transitions (pure)

/** Statuses each action may start from. */
export const ACTION_FROM: Record<IncidentAction, readonly IncidentStatus[]> = {
  investigate: ["OPEN", "INVESTIGATING"],
  update: ["OPEN", "INVESTIGATING"],
  close: ["OPEN", "INVESTIGATING"],
  reopen: ["CLOSED"],
  // The authority may be told after the incident is closed.
  "mark-reported": ["OPEN", "INVESTIGATING", "CLOSED"],
};

const PAST: Record<IncidentAction, string> = { investigate: "investigated", update: "edited", close: "closed", reopen: "reopened", "mark-reported": "marked as reported" };

/** Status after `action`, or an ApiError(409) when the action is not allowed from `current`. */
export function nextStatus(action: IncidentAction, current: string): IncidentStatus {
  if (!isIncidentStatus(current) || !ACTION_FROM[action].includes(current)) {
    const label = isIncidentStatus(current) ? STATUS_LABELS[current].toLowerCase() : current;
    const hint = current === "CLOSED" ? "; reopen it first" : "";
    throw new ApiError(409, `An incident that is ${label} cannot be ${PAST[action]}${hint}`);
  }
  switch (action) {
    case "investigate": return "INVESTIGATING";
    case "close": return "CLOSED";
    case "reopen": return "INVESTIGATING";
    default: return current;
  }
}

/** Actions the UI may offer for a status (manage permission assumed). */
export function availableActions(status: string, reportable: boolean): IncidentAction[] {
  return INCIDENT_ACTIONS.filter((action) => isIncidentStatus(status) && ACTION_FROM[action].includes(status) && (action !== "mark-reported" || reportable));
}

// ---------------------------------------------------------------- field rules (pure)

export interface IncidentFields {
  type: IncidentType;
  occurredAt: Date | null;
  reportedAt: Date;
  injuredEmployeeId: string | null;
  injuryNature: string | null;
  bodyPart: string | null;
  lostDays: number | null;
  actionDueOn: Date | null;
  authorityReportedOn?: Date | null;
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/**
 * First rule the merged incident breaks, or null when it is consistent.
 * `timeZone` is the company's: a date-only value (the authority report date)
 * may not be after today there.
 */
export function incidentFieldError(f: IncidentFields, now: Date = new Date(), timeZone = "UTC"): string | null {
  if (f.lostDays != null && (!Number.isInteger(f.lostDays) || f.lostDays < 0 || f.lostDays > MAX_LOST_DAYS)) return `Lost days must be a whole number from 0 to ${MAX_LOST_DAYS}`;
  if (f.type !== "INJURY" && (f.injuredEmployeeId || f.injuryNature || f.bodyPart || (f.lostDays ?? 0) > 0)) {
    return "Only injury incidents record an injured person, the injury or lost days";
  }
  if (f.occurredAt) {
    if (f.occurredAt.getTime() > now.getTime() + SKEW_MS) return "The incident cannot have happened in the future";
    if (f.occurredAt.getTime() > f.reportedAt.getTime() + SKEW_MS) return "The incident cannot have happened after it was reported";
  }
  const from = dayOf(f.occurredAt ?? f.reportedAt);
  if (f.actionDueOn && dayOf(f.actionDueOn) < from) return "The action due date cannot be before the incident";
  if (f.authorityReportedOn) {
    if (dayOf(f.authorityReportedOn) < from) return "The authority cannot have been told before the incident";
    if (dayOf(f.authorityReportedOn) > todayISO(now, timeZone)) return "The authority report date cannot be in the future";
  }
  return null;
}

/** Closing needs the root cause and the corrective action. */
export function closeError(f: { rootCause: string | null; correctiveAction: string | null }): string | null {
  if (!f.rootCause?.trim()) return "Record the root cause before closing";
  if (!f.correctiveAction?.trim()) return "Record the corrective action before closing";
  return null;
}

/** An action is overdue while the incident is not closed and its due date is before today. */
export function isActionOverdue(row: Pick<SafetyIncident, "status" | "actionDueOn">, today: Date): boolean {
  return row.status !== "CLOSED" && !!row.actionDueOn && dayOf(row.actionDueOn) < dayOf(today);
}

/** A lost-time injury: an injury with at least one day lost. */
export const isLostTimeInjury = (row: Pick<SafetyIncident, "type" | "lostDays">) => row.type === "INJURY" && (row.lostDays ?? 0) > 0;

// ---------------------------------------------------------------- numbering

/** "INC/2026/" prefix for a year. */
export const incidentPrefix = (year: number) => `INC/${year}/`;

/** Next number after the highest existing one with the prefix (gaps are never refilled). */
export function nextIncidentNo(prefix: string, existing: (string | null)[]): string {
  let max = 0;
  for (const value of existing) {
    if (!value?.startsWith(prefix)) continue;
    const n = Number(value.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

type Tx = Pick<Prisma.TransactionClient, "$executeRaw" | "$executeRawUnsafe" | "$queryRaw" | "safetyIncident">;

/** Allocate "INC/YYYY/NNNN", unique per company; serialised by an advisory lock held to the end of the transaction. */
export async function allocateIncidentNo(tx: Tx, companyId: string, on: Date): Promise<string> {
  const prefix = incidentPrefix(on.getUTCFullYear());
  await lockKey(tx, `safety-incident:${companyId}:${prefix}`);
  const rows = await tx.safetyIncident.findMany({ where: { companyId, incidentNo: { startsWith: prefix } }, select: { incidentNo: true } });
  return nextIncidentNo(prefix, rows.map((row) => row.incidentNo));
}

// ---------------------------------------------------------------- validation schemas

const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.string().trim().max(max).optional().nullable().transform((value) => (value ? value : null));
const optId = z.string().trim().max(64).optional().nullable().transform((value) => value || null);
const instant = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const day = dateOnlySchema.transform((value) => parseDateOnly(value)!);
const lostDays = z.number().int().min(0).max(MAX_LOST_DAYS);

export const reportSchema = z.object({
  type: z.enum(INCIDENT_TYPES),
  severity: z.enum(INCIDENT_SEVERITIES).default("LOW"),
  description: text(4000),
  occurredAt: instant.optional().nullable(),
  locationId: optId,
  area: optText(200),
  injuredEmployeeId: optId,
  injuryNature: optText(200),
  bodyPart: optText(120),
  lostDays: lostDays.optional().nullable(),
});
export type ReportInput = z.infer<typeof reportSchema>;

/** Editable fields: omitted = unchanged, null = cleared. */
const editable = {
  type: z.enum(INCIDENT_TYPES).optional(),
  severity: z.enum(INCIDENT_SEVERITIES).optional(),
  description: text(4000).optional(),
  occurredAt: instant.nullable().optional(),
  locationId: z.string().trim().max(64).nullable().optional(),
  area: z.string().trim().max(200).nullable().optional(),
  injuredEmployeeId: z.string().trim().max(64).nullable().optional(),
  injuryNature: z.string().trim().max(200).nullable().optional(),
  bodyPart: z.string().trim().max(120).nullable().optional(),
  lostDays: lostDays.nullable().optional(),
  rootCause: z.string().trim().max(4000).nullable().optional(),
  correctiveAction: z.string().trim().max(4000).nullable().optional(),
  actionOwnerId: z.string().trim().max(64).nullable().optional(),
  actionDueOn: day.nullable().optional(),
  reportable: z.boolean().optional(),
};

export const patchSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("investigate"),
    rootCause: z.string().trim().max(4000).nullable().optional(),
    correctiveAction: z.string().trim().max(4000).nullable().optional(),
    actionOwnerId: z.string().trim().max(64).nullable().optional(),
    actionDueOn: day.nullable().optional(),
    note: z.string().trim().max(2000).optional(),
  }),
  z.object({ action: z.literal("update"), ...editable }),
  z.object({
    action: z.literal("close"),
    rootCause: z.string().trim().max(4000).optional(),
    correctiveAction: z.string().trim().max(4000).optional(),
    lostDays: lostDays.nullable().optional(),
    note: z.string().trim().max(2000).optional(),
  }),
  z.object({ action: z.literal("reopen"), reason: text(2000) }),
  z.object({ action: z.literal("mark-reported"), authorityReportedOn: day, authorityRef: text(200) }),
]);
export type PatchInput = z.infer<typeof patchSchema>;

// ---------------------------------------------------------------- access

export type SafetySession = { sub: string; role: Role; companyId: string; employeeId?: string | null };
const NONE_WHERE: Prisma.SafetyIncidentWhereInput = { id: { in: [] } };

/**
 * Plants a PLANT/COMPANY scope covers: null = every plant (incidents without
 * a plant included), [] = none. PLANT without plant rows falls back to the
 * plant of the user's own employee record, as in scopedEmployeeWhere.
 */
export async function scopePlants(session: SafetySession, scope: PermissionScope): Promise<string[] | null> {
  const ids = await plantIdsFor(session);
  if (scope === "COMPANY") return ids;
  if (scope !== "PLANT") return [];
  if (ids) return ids;
  if (!session.employeeId) return [];
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId ? [own.locationId] : [];
}

const plantWhere = (ids: string[] | null): Prisma.SafetyIncidentWhereInput => (ids === null ? {} : { locationId: { in: ids } });

export interface SafetyAccess {
  viewScope: PermissionScope;
  manageScope: PermissionScope;
  reportScope: PermissionScope;
  /** Plants the manage scope covers (null = all, [] = none). */
  managePlants: string[] | null;
  /** Incidents the session may open (always includes companyId). */
  where: Prisma.SafetyIncidentWhereInput;
  /** Widest employee scope the session has here (for naming people). */
  peopleScope: PermissionScope;
}

export async function safetyAccess(session: SafetySession): Promise<SafetyAccess> {
  const [viewScope, manageScope, reportScope] = await Promise.all([
    permissionScope(session, "safety.incidents.view"),
    permissionScope(session, "safety.incidents.manage"),
    permissionScope(session, "safety.incidents.report"),
  ]);
  const me = session.employeeId ?? null;
  const parts: Prisma.SafetyIncidentWhereInput[] = [];
  if (viewScope === "COMPANY" || viewScope === "PLANT") parts.push(plantWhere(await scopePlants(session, viewScope)));
  else if (viewScope === "TEAM") {
    const team = await scopedEmployeeWhere(session, "TEAM");
    parts.push({ OR: [{ employee: { is: team } }, { injuredEmployee: { is: team } }, { createdById: session.sub }] });
  } else if (viewScope === "OWN") {
    parts.push(me ? { OR: [{ employeeId: me }, { injuredEmployeeId: me }, { createdById: session.sub }] } : { createdById: session.sub });
  }
  const managePlants = manageScope === "NONE" ? [] : await scopePlants(session, manageScope);
  if (manageScope !== "NONE") parts.push(plantWhere(managePlants));
  if (me && viewScope !== "NONE") parts.push({ actionOwnerId: me });

  const open = parts.some((part) => Object.keys(part).length === 0);
  const where: Prisma.SafetyIncidentWhereInput = open ? { companyId: session.companyId } : parts.length ? { companyId: session.companyId, OR: parts } : { companyId: session.companyId, ...NONE_WHERE };
  const peopleScope = [viewScope, manageScope].reduce<PermissionScope>((a, b) => (scopeAtLeast(a, b) ? a : b), "NONE");
  return { viewScope, manageScope, reportScope, managePlants, where, peopleScope };
}

/** True when the manage scope covers an incident at `locationId`. */
export function managesIncident(access: Pick<SafetyAccess, "manageScope" | "managePlants">, locationId: string | null): boolean {
  if (access.manageScope === "NONE") return false;
  if (access.managePlants === null) return true;
  return !!locationId && access.managePlants.includes(locationId);
}

/** Of `ids`, the employees the session may name (its own record always). */
export async function visibleEmployeeIds(session: SafetySession, scope: PermissionScope, ids: (string | null | undefined)[]): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const visible = new Set<string>(session.employeeId && wanted.includes(session.employeeId) ? [session.employeeId] : []);
  const rest = wanted.filter((id) => !visible.has(id));
  if (!rest.length || scope === "NONE") return visible;
  const rows = await db.employee.findMany({ where: { AND: [{ companyId: session.companyId, id: { in: rest } }, await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
  for (const row of rows) visible.add(row.id);
  return visible;
}

/** Active employees of the company in `scope` (for pickers and checks); one id when `id` is given. */
export async function employeesInScope(session: SafetySession, scope: PermissionScope, filter: { id?: string; q?: string; take?: number } = {}) {
  const q = filter.q?.trim();
  return db.employee.findMany({
    where: {
      AND: [
        { companyId: session.companyId, status: { not: "EXITED" } },
        filter.id ? { id: filter.id } : {},
        scope === "OWN" ? (session.employeeId ? { id: session.employeeId } : { id: { in: [] } }) : await scopedEmployeeWhere(session, scope),
        q ? { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { employeeCode: { contains: q } }] } : {},
      ],
    },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, location: { select: { name: true } } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    take: filter.take ?? 30,
  });
}

/** Plants the session may pick when reporting or filtering: its plant access, or every active plant. */
export async function selectablePlants(session: SafetySession) {
  const ids = await plantIdsFor(session);
  return db.location.findMany({ where: { companyId: session.companyId, isActive: true, ...(ids ? { id: { in: ids } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } });
}

// ---------------------------------------------------------------- presentation

export const incidentInclude = {
  location: { select: { id: true, name: true } },
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } },
  injuredEmployee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } },
} satisfies Prisma.SafetyIncidentInclude;
export type IncidentRow = Prisma.SafetyIncidentGetPayload<{ include: typeof incidentInclude }>;

type PersonRow = { id: string; employeeCode: string; firstName: string; lastName: string | null };
export type PersonView = { id: string; code: string; name: string } | { hidden: true };

function person(row: PersonRow | null | undefined, visible: Set<string>): PersonView | null {
  if (!row) return null;
  if (!visible.has(row.id)) return { hidden: true };
  return { id: row.id, code: row.employeeCode, name: [row.firstName, row.lastName].filter(Boolean).join(" ").trim() };
}

/**
 * The incident as the viewer may see it. People outside the viewer's
 * employee scope are shown as hidden, and the injury details of a hidden
 * injured person are withheld.
 */
export function presentIncident(row: IncidentRow, opts: { visible: Set<string>; owners: Map<string, PersonRow>; today: Date; canManage: boolean }) {
  const injured = person(row.injuredEmployee, opts.visible);
  const injuredHidden = !!injured && "hidden" in injured;
  const status = (isIncidentStatus(row.status) ? row.status : "OPEN") as IncidentStatus;
  return {
    id: row.id,
    incidentNo: row.incidentNo,
    type: row.type, typeLabel: TYPE_LABELS[row.type],
    severity: row.severity, severityLabel: SEVERITY_LABELS[row.severity],
    status, statusLabel: STATUS_LABELS[status],
    description: row.description,
    occurredAt: row.occurredAt, reportedAt: row.reportedAt, closedAt: row.closedAt, updatedAt: row.updatedAt,
    plant: row.location ? { id: row.location.id, name: row.location.name } : null,
    area: row.area,
    reporter: person(row.employee, opts.visible),
    injured,
    injuryNature: injuredHidden ? null : row.injuryNature,
    bodyPart: injuredHidden ? null : row.bodyPart,
    lostDays: row.lostDays,
    lostTime: isLostTimeInjury(row),
    rootCause: row.rootCause,
    correctiveAction: row.correctiveAction,
    actionOwner: row.actionOwnerId ? person(opts.owners.get(row.actionOwnerId), opts.visible) ?? { hidden: true as const } : null,
    actionDueOn: row.actionDueOn ? dayOf(row.actionDueOn) : null,
    actionOverdue: isActionOverdue(row, opts.today),
    reportable: row.reportable,
    authorityReportedOn: row.authorityReportedOn ? dayOf(row.authorityReportedOn) : null,
    authorityRef: row.authorityRef,
    reportPending: row.reportable && !row.authorityReportedOn,
    canManage: opts.canManage,
    actions: opts.canManage ? availableActions(status, row.reportable) : [],
  };
}

/** Present many rows, resolving visible people and action owners in two queries. */
export async function presentIncidents(session: SafetySession, access: SafetyAccess, rows: IncidentRow[], today: Date) {
  const ownerIds = [...new Set(rows.map((row) => row.actionOwnerId).filter((id): id is string => !!id))];
  const owners = new Map<string, PersonRow>(
    ownerIds.length
      ? (await db.employee.findMany({ where: { companyId: session.companyId, id: { in: ownerIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } })).map((e) => [e.id, e])
      : [],
  );
  const visible = await visibleEmployeeIds(session, access.peopleScope, [...rows.flatMap((row) => [row.employeeId, row.injuredEmployeeId]), ...ownerIds]);
  // An action owner always sees their own name, a reporter theirs.
  return rows.map((row) => presentIncident(row, { visible, owners, today, canManage: managesIncident(access, row.locationId) }));
}

// ---------------------------------------------------------------- summary

export interface SummaryRow { type: IncidentType; severity: IncidentSeverity; status: string; lostDays: number | null; reportable: boolean; authorityReportedOn: Date | null }

export interface IncidentSummary {
  total: number;
  byType: Record<IncidentType, number>;
  bySeverity: Record<IncidentSeverity, number>;
  byStatus: Record<IncidentStatus, number>;
  lostDays: number;
  lostTimeInjuries: number;
  reportablePending: number;
  /** Per million man-hours; null unless man-hours were supplied. */
  ltifr: number | null;
  manHours: number | null;
}

/** LTIFR = lost-time injuries x 1,000,000 / man-hours, 2 decimals; null without positive man-hours (never estimated). */
export function ltifr(lostTimeInjuries: number, manHours: number | null | undefined): number | null {
  if (manHours == null || !Number.isFinite(manHours) || manHours <= 0) return null;
  return Math.round((lostTimeInjuries * 1_000_000 * 100) / manHours) / 100;
}

/** Counts for a set of incidents (the period's). */
export function summarize(rows: SummaryRow[], manHours?: number | null): IncidentSummary {
  const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  const byType = zero(INCIDENT_TYPES);
  const bySeverity = zero(INCIDENT_SEVERITIES);
  const byStatus = zero(INCIDENT_STATUSES);
  let lostDays = 0;
  let lostTimeInjuries = 0;
  let reportablePending = 0;
  for (const row of rows) {
    byType[row.type] += 1;
    bySeverity[row.severity] += 1;
    if (isIncidentStatus(row.status)) byStatus[row.status] += 1;
    lostDays += row.lostDays ?? 0;
    if (isLostTimeInjury(row)) lostTimeInjuries += 1;
    if (row.reportable && !row.authorityReportedOn) reportablePending += 1;
  }
  const hours = manHours != null && manHours > 0 ? manHours : null;
  return { total: rows.length, byType, bySeverity, byStatus, lostDays, lostTimeInjuries, reportablePending, ltifr: ltifr(lostTimeInjuries, hours), manHours: hours };
}

/** Where-fragment for incidents that happened in [from, to] (occurredAt, else reportedAt). Dates are UTC days, inclusive. */
export function periodWhere(from: Date | null, to: Date | null): Prisma.SafetyIncidentWhereInput {
  if (!from && !to) return {};
  const range = { ...(from ? { gte: from } : {}), ...(to ? { lt: new Date(to.getTime() + 86_400_000) } : {}) };
  return { OR: [{ occurredAt: range }, { occurredAt: null, reportedAt: range }] };
}

/** Period summary plus actions overdue today (across all open incidents in view, whatever the period). */
export async function incidentSummary(where: Prisma.SafetyIncidentWhereInput, opts: { from: Date | null; to: Date | null; today: Date; manHours?: number | null }) {
  const [rows, openOverdueActions] = await Promise.all([
    db.safetyIncident.findMany({ where: { AND: [where, periodWhere(opts.from, opts.to)] }, select: { type: true, severity: true, status: true, lostDays: true, reportable: true, authorityReportedOn: true } }),
    db.safetyIncident.count({ where: { AND: [where, { status: { not: "CLOSED" }, actionDueOn: { lt: opts.today } }] } }),
  ]);
  return { ...summarize(rows, opts.manHours), openOverdueActions };
}

// ---------------------------------------------------------------- notifications

/**
 * Logins to tell about a new incident: active ADMIN/HR users whose plant
 * access covers the incident's plant, plus the reporter's direct manager
 * (MANAGER role). The reporter's own login is left out.
 */
export async function incidentWatchers(client: Pick<Prisma.TransactionClient, "user">, companyId: string, reporterEmployeeId: string | null, locationId: string | null, reporterUserId: string): Promise<string[]> {
  const users = await client.user.findMany({
    where: {
      companyId, isActive: true,
      OR: [
        { role: { in: ["ADMIN", "HR"] } },
        ...(reporterEmployeeId ? [{ role: "MANAGER" as const, employee: { is: { companyId, reports: { some: { id: reporterEmployeeId, companyId } } } } }] : []),
      ],
    },
    select: { id: true, role: true, plantAccess: { select: { locationId: true } } },
  });
  return users
    .filter((user) => user.id !== reporterUserId)
    .filter((user) => user.role === "ADMIN" || user.role === "MANAGER" || !user.plantAccess.length || (!!locationId && user.plantAccess.some((row) => row.locationId === locationId)))
    .map((user) => user.id);
}
