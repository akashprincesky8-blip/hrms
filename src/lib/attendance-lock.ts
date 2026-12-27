import { Prisma, type ApprovalRequest, type AttendancePeriod, type AttendancePeriodStatus, type PayrollStatus, type Role } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { getCompanySettings } from "./attendance";
import { startApproval } from "./approvals";
import { permissionScope } from "./permissions";
import { plantIdsFor } from "./plant-scope";
import { currentMonth, monthEnd, monthStart } from "./utils";
import { attendanceSuspensions } from "./attendance-suspension";
import { lockKey, periodLockKey } from "./db-lock";

/**
 * Monthly attendance lock.
 *
 * A period (AttendancePeriod) covers one month of one company, either the
 * whole company (locationId null) or one plant. It moves
 *
 *   OPEN → HR_PREPARED → DEPT_VERIFIED → LOCK_REQUESTED → LOCKED
 *
 * prepare (HR, only when no exceptions remain) → one sign-off per department
 * with people on the rolls that month → lock request through the approval
 * engine (ATTENDANCE_LOCK) → LOCKED. A rejected or cancelled lock request goes
 * back to DEPT_VERIFIED. Unlocking needs a reason and its own approval
 * (ATTENDANCE_UNLOCK) and is refused once payroll for the month is
 * calculated, approved or paid; an approved unlock goes back to HR_PREPARED
 * with the sign-offs cleared.
 *
 * While LOCKED the database (lock-guard triggers, MySQL migration
 * 20270101000001_mysql_guards) refuses changes to AttendanceRecord,
 * RegularizationRequest, LateAdjustment, AttendanceCorrection, OvertimeLog and
 * HourExtensionRequest rows of that month, except payroll's own writes. Routes check `lockedAttendanceMonth` first to
 * answer with a plain 409 before doing any work.
 *
 * Plant vs company rule: a month is locked EITHER company-wide OR plant by
 * plant, decided by the first period prepared for that month. A company-wide
 * period is refused while any plant period of the month exists, and a plant
 * period is refused while a company-wide period of the month exists. This
 * keeps one owner per attendance row: the trigger, payroll and the department
 * checklist never have to merge two overlapping sign-off trails.
 */

type Tx = Prisma.TransactionClient;
/** A transaction or the shared client (PrismaClient satisfies TransactionClient). */
type Client = Tx;

export const PERIOD_STATUSES: readonly AttendancePeriodStatus[] = ["OPEN", "HR_PREPARED", "DEPT_VERIFIED", "LOCK_REQUESTED", "LOCKED"];

export const PERIOD_STATUS_LABELS: Record<AttendancePeriodStatus, string> = {
  OPEN: "Open",
  HR_PREPARED: "Prepared by HR",
  DEPT_VERIFIED: "Verified by departments",
  LOCK_REQUESTED: "Lock requested",
  LOCKED: "Locked",
};

export type LockAction = "prepare" | "verify" | "request-lock" | "request-unlock";

const ALLOWED_FROM: Record<LockAction, AttendancePeriodStatus> = {
  prepare: "OPEN",
  verify: "HR_PREPARED",
  "request-lock": "DEPT_VERIFIED",
  "request-unlock": "LOCKED",
};

/** Why `action` is not allowed from `status`, or null when it is. */
export function transitionError(action: LockAction, status: AttendancePeriodStatus): string | null {
  if (ALLOWED_FROM[action] === status) return null;
  if (status === "LOCKED" && action !== "request-unlock") return "Attendance for this month is already locked";
  switch (action) {
    case "prepare":
      return `Attendance for this month is already prepared (${PERIOD_STATUS_LABELS[status]})`;
    case "verify":
      return status === "OPEN" ? "HR has not prepared this month yet" : `Department sign-off is closed (${PERIOD_STATUS_LABELS[status]})`;
    case "request-lock":
      if (status === "LOCK_REQUESTED") return "A lock request is already waiting for approval";
      return status === "OPEN" ? "HR has not prepared this month yet" : "Every department must sign off before the lock can be requested";
    case "request-unlock":
      return "Only a locked month can be unlocked";
  }
}

export interface Verification { departmentId: string | null; userId: string; at: string; note: string | null }

export function readVerifications(json: Prisma.JsonValue | null | undefined): Verification[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.userId !== "string" || typeof row.at !== "string") return [];
    return [{
      departmentId: typeof row.departmentId === "string" ? row.departmentId : null,
      userId: row.userId, at: row.at, note: typeof row.note === "string" ? row.note : null,
    }];
  });
}

/** Departments (null = employees without a department) still waiting for a sign-off. */
export function missingDepartments(required: (string | null)[], verifications: Verification[]): (string | null)[] {
  const signed = new Set(verifications.map((v) => v.departmentId));
  return required.filter((id) => !signed.has(id));
}

/** Status after a sign-off: DEPT_VERIFIED once every required department signed. */
export function statusAfterVerify(required: (string | null)[], verifications: Verification[]): "HR_PREPARED" | "DEPT_VERIFIED" {
  return required.length > 0 && missingDepartments(required, verifications).length === 0 ? "DEPT_VERIFIED" : "HR_PREPARED";
}

/** Plant vs company rule (see the file comment): why a new period for `locationId` may not start, or null. */
export function scopeConflict(locationId: string | null, existing: { locationId: string | null }[], month: string): string | null {
  if (locationId === null) {
    return existing.some((p) => p.locationId !== null)
      ? `Attendance for ${month} is being locked plant by plant; lock each plant instead of the whole company`
      : null;
  }
  return existing.some((p) => p.locationId === null)
    ? `Attendance for ${month} is being locked for the whole company; plant-wise locking is not available this month`
    : null;
}

/** Why a payroll run blocks unlocking its month, or null. */
export function payrollUnlockBlock(run: { status: PayrollStatus; approvedAt: Date | null; paidAt: Date | null } | null, month: string): string | null {
  if (!run) return null;
  if (run.status === "LOCKED" || run.approvedAt || run.paidAt) return `Payroll for ${month} is approved or paid; its attendance can never be unlocked`;
  if (run.status === "COMPLETED") return `Payroll for ${month} is already calculated; discard the calculation on the Payroll page first, then request the unlock`;
  if (run.status === "PROCESSING") return `Payroll for ${month} is being processed; wait for it to finish before unlocking`;
  return null;
}

/** The month named by the database lock guard's error, or null for any other error. */
export function lockedMonthOf(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Attendance for (\d{4}-\d{2}) is locked/.exec(message)?.[1] ?? null;
}

// ---------------------------------------------------------------- database

function monthRange(month: string) {
  const start = monthStart(month);
  const end = monthEnd(month);
  return { start, lastDay: new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())), end };
}

/** Employees of the scope (any status): owners of pending requests and punches. */
function scopeWhere(companyId: string, locationId: string | null): Prisma.EmployeeWhereInput {
  return { companyId, ...(locationId ? { locationId } : {}) };
}

/** Employees on the rolls during the month (the same set payroll pays). */
export function rosterWhere(companyId: string, month: string, locationId: string | null): Prisma.EmployeeWhereInput {
  const { start, end } = monthRange(month);
  return { ...scopeWhere(companyId, locationId), dateOfJoining: { lte: end }, OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: start } }] };
}

/** Serialise workflow transitions of one company/month (company and plant periods alike). */
async function serializeMonth(tx: Tx, companyId: string, month: string) {
  await lockKey(tx, `hrms-attendance-period:${companyId}:${month}`);
}

/**
 * The attendance-lock key of a company/month. The lock-guard triggers (the
 * tables listed at the top of this file) take it SHARED (`SELECT ... FROM HrmsLock ... FOR
 * SHARE`) before checking for a LOCKED period; locking or unlocking a month
 * takes it EXCLUSIVE, so it waits for in-flight writes of that month.
 */
export const attendanceLockKey = (companyId: string, month: string) => `attlock:${companyId}:${month}`;

export type ExceptionKind = "REGULARIZATION" | "LATE_ADJUSTMENT" | "LEAVE" | "OVERTIME" | "HOUR_EXTENSION" | "GATE_PASS" | "INCOMPLETE_PUNCH" | "SUSPENSION";

export const EXCEPTION_LABELS: Record<ExceptionKind, string> = {
  REGULARIZATION: "Pending regularization",
  LATE_ADJUSTMENT: "Pending late adjustment",
  LEAVE: "Pending leave",
  OVERTIME: "Pending overtime",
  HOUR_EXTENSION: "Pending hour extension",
  GATE_PASS: "Open gate pass",
  INCOMPLETE_PUNCH: "Incomplete punch",
  SUSPENSION: "Attendance on a suspension day",
};

const EXCEPTION_LINKS: Record<ExceptionKind, string> = {
  REGULARIZATION: "/attendance",
  LATE_ADJUSTMENT: "/attendance",
  LEAVE: "/leave",
  OVERTIME: "/overtime",
  HOUR_EXTENSION: "/attendance",
  GATE_PASS: "/field",
  INCOMPLETE_PUNCH: "/attendance",
  SUSPENSION: "/attendance/corrections",
};

/** Statuses that count a day as worked; a suspension day may not carry them. */
export const WORKED_STATUSES = ["PRESENT", "LATE", "HALF_DAY"] as const;

export interface ExceptionItem {
  kind: ExceptionKind;
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  departmentId: string | null;
  date: string;
  detail: string;
  href: string;
}

export interface ExceptionReport { items: ExceptionItem[]; counts: Record<ExceptionKind, number>; total: number }

const LIST_LIMIT = 200;
const employeeSelect = { id: true, employeeCode: true, firstName: true, lastName: true, departmentId: true } as const;
type EmployeeBrief = { id: string; employeeCode: string; firstName: string; lastName: string; departmentId: string | null };
const iso = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Everything that must be resolved before a month can be prepared or locked,
 * for the period's scope: pending regularizations, late adjustments, leave,
 * overtime and hour extensions, gate passes not closed, punches with an IN
 * and no OUT (or the reverse), and days of a disciplinary suspension that
 * still carry punches or a worked status (payroll pays those days as
 * suspension, so the register must not show them worked). Mirrors the checks
 * payroll itself refuses to run with.
 */
export async function collectExceptions(client: Client, companyId: string, month: string, locationId: string | null): Promise<ExceptionReport> {
  const { start, lastDay, end } = monthRange(month);
  const employee = scopeWhere(companyId, locationId);
  const days = { gte: start, lte: lastDay };
  const settings = await getCompanySettings(companyId, client);
  const otStatuses = settings.otRules.requirePreApproval ? (["PENDING", "AUTO_DRAFT"] as const) : (["PENDING"] as const);

  const regularizationWhere: Prisma.RegularizationRequestWhereInput = { status: "PENDING", date: days, employee };
  const lateWhere: Prisma.LateAdjustmentWhereInput = { status: "PENDING", date: days, attendance: { companyId, employee } };
  const leaveWhere: Prisma.LeaveRequestWhereInput = { status: "PENDING", startDate: { lte: end }, endDate: { gte: start }, employee };
  const otWhere: Prisma.OvertimeLogWhereInput = { companyId, status: { in: [...otStatuses] }, date: days, employee };
  const extensionWhere: Prisma.HourExtensionRequestWhereInput = { companyId, status: "PENDING", date: days, employee };
  const passWhere: Prisma.GatePassWhereInput = { status: { in: ["PENDING", "APPROVED"] }, returnAt: null, date: days, attendance: { companyId, employee } };
  const punchWhere: Prisma.AttendanceRecordWhereInput = { companyId, date: days, employee, OR: [{ checkInAt: { not: null }, checkOutAt: null }, { checkInAt: null, checkOutAt: { not: null } }] };

  // Sequential on purpose: inside an interactive transaction these share one
  // connection, and concurrent queries on one connection are not supported.
  const regularizations = await client.regularizationRequest.findMany({ where: regularizationWhere, select: { id: true, date: true, reason: true, employee: { select: employeeSelect } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  const lates = await client.lateAdjustment.findMany({ where: lateWhere, select: { id: true, date: true, requestedMinutes: true, attendance: { select: { employee: { select: employeeSelect } } } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  const leaves = await client.leaveRequest.findMany({ where: leaveWhere, select: { id: true, startDate: true, endDate: true, days: true, employee: { select: employeeSelect } }, orderBy: { startDate: "asc" }, take: LIST_LIMIT });
  const overtime = await client.overtimeLog.findMany({ where: otWhere, select: { id: true, date: true, actualMinutes: true, status: true, employee: { select: employeeSelect } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  const extensions = await client.hourExtensionRequest.findMany({ where: extensionWhere, select: { id: true, date: true, requestedMinutes: true, employee: { select: employeeSelect } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  const passes = await client.gatePass.findMany({ where: passWhere, select: { id: true, date: true, kind: true, status: true, exitAt: true, attendance: { select: { employee: { select: employeeSelect } } } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  const punches = await client.attendanceRecord.findMany({ where: punchWhere, select: { id: true, date: true, checkInAt: true, employee: { select: employeeSelect } }, orderBy: { date: "asc" }, take: LIST_LIMIT });
  // Suspension days (company-wide list, then narrowed to the scope) that still
  // carry punches or a worked status.
  const suspensions = await attendanceSuspensions(client, { companyId, employeeId: null, companyWide: true, from: start, to: lastDay });
  const suspendedIds = suspensions.suspendedEmployees.map((s) => s.employeeId);
  const suspendedWorked = suspendedIds.length
    ? (await client.attendanceRecord.findMany({
      where: { companyId, date: days, employeeId: { in: suspendedIds }, employee, OR: [{ checkInAt: { not: null } }, { status: { in: [...WORKED_STATUSES] } }] },
      select: { id: true, date: true, status: true, employeeId: true, employee: { select: employeeSelect } }, orderBy: { date: "asc" },
    })).filter((r) => suspensions.isSuspended(r.employeeId, r.date))
    : [];
  const total = (rows: unknown[], count: () => Promise<number>) => (rows.length < LIST_LIMIT ? Promise.resolve(rows.length) : count());
  const counts = [
    await total(regularizations, () => client.regularizationRequest.count({ where: regularizationWhere })),
    await total(lates, () => client.lateAdjustment.count({ where: lateWhere })),
    await total(leaves, () => client.leaveRequest.count({ where: leaveWhere })),
    await total(overtime, () => client.overtimeLog.count({ where: otWhere })),
    await total(extensions, () => client.hourExtensionRequest.count({ where: extensionWhere })),
    await total(passes, () => client.gatePass.count({ where: passWhere })),
    await total(punches, () => client.attendanceRecord.count({ where: punchWhere })),
    suspendedWorked.length,
  ];

  const item = (kind: ExceptionKind, id: string, who: EmployeeBrief, date: Date, detail: string): ExceptionItem => ({
    kind, id, employeeId: who.id, employeeCode: who.employeeCode, employeeName: `${who.firstName} ${who.lastName}`.trim(),
    departmentId: who.departmentId, date: iso(date), detail, href: EXCEPTION_LINKS[kind],
  });
  const items: ExceptionItem[] = [
    ...regularizations.map((r) => item("REGULARIZATION", r.id, r.employee, r.date, r.reason.slice(0, 120))),
    ...lates.map((r) => item("LATE_ADJUSTMENT", r.id, r.attendance.employee, r.date, `${r.requestedMinutes} min requested`)),
    ...leaves.map((r) => item("LEAVE", r.id, r.employee, r.startDate, `${iso(r.startDate)} to ${iso(r.endDate)} (${String(r.days)} day(s))`)),
    ...overtime.map((r) => item("OVERTIME", r.id, r.employee, r.date, `${r.actualMinutes} min, ${r.status === "AUTO_DRAFT" ? "not submitted" : "awaiting approval"}`)),
    ...extensions.map((r) => item("HOUR_EXTENSION", r.id, r.employee, r.date, `${r.requestedMinutes} min extra time awaiting review`)),
    ...passes.map((r) => item("GATE_PASS", r.id, r.attendance.employee, r.date, `${r.kind}: ${r.status === "PENDING" ? "awaiting approval" : r.exitAt ? "out, not returned" : "approved, not closed"}`)),
    ...punches.map((r) => item("INCOMPLETE_PUNCH", r.id, r.employee, r.date, r.checkInAt ? "IN without OUT" : "OUT without IN")),
    ...suspendedWorked.slice(0, LIST_LIMIT).map((r) => item("SUSPENSION", r.id, r.employee, r.date, `Suspended, but marked ${r.status.toLowerCase().replace("_", " ")}; correct the day`)),
  ];
  const [REGULARIZATION, LATE_ADJUSTMENT, LEAVE, OVERTIME, HOUR_EXTENSION, GATE_PASS, INCOMPLETE_PUNCH, SUSPENSION] = counts;
  const byKind = { REGULARIZATION, LATE_ADJUSTMENT, LEAVE, OVERTIME, HOUR_EXTENSION, GATE_PASS, INCOMPLETE_PUNCH, SUSPENSION };
  return { items, counts: byKind, total: counts.reduce((sum, n) => sum + n, 0) };
}

/** "3 pending leave, 1 incomplete punch" */
export function summarizeExceptions(counts: Partial<Record<ExceptionKind, number>>): string {
  return (Object.keys(counts) as ExceptionKind[]).filter((kind) => (counts[kind] ?? 0) > 0).map((kind) => `${counts[kind]} × ${EXCEPTION_LABELS[kind].toLowerCase()}`).join(", ");
}

/** A 409 that carries the exception list, so the API can return it. */
export class LockExceptionsError extends ApiError {
  exceptions: ExceptionReport;
  constructor(message: string, exceptions: ExceptionReport) {
    super(409, message);
    this.exceptions = exceptions;
  }
}

export interface RequiredDepartment { id: string | null; name: string; code: string | null; headEmployeeId: string | null; employees: number }

/** Departments with people on the rolls in the period's scope; `id: null` groups people without a department. */
export async function requiredDepartments(client: Client, companyId: string, month: string, locationId: string | null): Promise<RequiredDepartment[]> {
  const groups = await client.employee.groupBy({ by: ["departmentId"], where: rosterWhere(companyId, month, locationId), _count: { _all: true } });
  const ids = groups.map((g) => g.departmentId).filter((id): id is string => !!id);
  const departments = ids.length ? await client.department.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true, code: true, headEmployeeId: true } }) : [];
  const byId = new Map(departments.map((d) => [d.id, d]));
  return groups
    .map((g) => {
      const dept = g.departmentId ? byId.get(g.departmentId) : undefined;
      return { id: g.departmentId, name: dept?.name ?? "No department", code: dept?.code ?? null, headEmployeeId: dept?.headEmployeeId ?? null, employees: g._count._all };
    })
    .sort((a, b) => (a.id === null ? 1 : b.id === null ? -1 : a.name.localeCompare(b.name)));
}

type LockSession = { sub: string; role: Role; companyId: string; employeeId?: string | null };

/** May the session prepare / request lock or unlock for this scope (attendance.lock + plant access)? */
export async function canManagePeriod(session: LockSession, locationId: string | null): Promise<boolean> {
  const scope = await permissionScope(session, "attendance.lock");
  if (scope === "NONE") return false;
  const plants = await plantIdsFor(session);
  if (locationId === null) return scope === "COMPANY" && plants === null;
  if (plants) return plants.includes(locationId);
  if (scope === "COMPANY") return true;
  if (scope !== "PLANT" || !session.employeeId) return false;
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId === locationId;
}

export type VerifyCapacity = "HEAD" | "MANAGER" | "ON_BEHALF";

/**
 * How the session may sign off each department: as its head
 * (Department.headEmployeeId), as a MANAGER whose direct reports (plus
 * themself) are everyone of that department on the period's roll, or on
 * behalf (HR/ADMIN holding
 * attendance.lock for the scope; a note is then required).
 */
export async function verifyCapacities(client: Client, session: LockSession, month: string, locationId: string | null, departments: RequiredDepartment[], canManage: boolean): Promise<Map<string | null, VerifyCapacity>> {
  const result = new Map<string | null, VerifyCapacity>();
  const teamDepartments = new Set<string | null>();
  if (session.role === "MANAGER" && session.employeeId) {
    // A manager signs off a department only when its whole roll is their
    // direct reports (and themself): people of the department they do not
    // manage must be signed off by the head or by HR on behalf.
    const roster = rosterWhere(session.companyId, month, locationId);
    const team = await client.employee.groupBy({ by: ["departmentId"], where: { AND: [roster, { managerId: session.employeeId }] }, _count: { _all: true } });
    const own = await client.employee.findFirst({ where: { AND: [roster, { id: session.employeeId }] }, select: { departmentId: true } });
    for (const t of team) {
      const covered = t._count._all + (own && own.departmentId === t.departmentId ? 1 : 0);
      const dept = departments.find((d) => d.id === t.departmentId);
      if (dept && covered >= dept.employees) teamDepartments.add(t.departmentId);
    }
  }
  for (const dept of departments) {
    if (dept.id && session.employeeId && dept.headEmployeeId === session.employeeId) result.set(dept.id, "HEAD");
    else if (dept.id && teamDepartments.has(dept.id)) result.set(dept.id, "MANAGER");
    else if (canManage) result.set(dept.id, "ON_BEHALF");
  }
  return result;
}

async function assertLocation(client: Client, companyId: string, locationId: string | null) {
  if (!locationId) return null;
  const location = await client.location.findFirst({ where: { id: locationId, companyId }, select: { id: true, name: true } });
  if (!location) throw new ApiError(404, "Plant not found");
  return location;
}

async function assertCanManage(session: LockSession, locationId: string | null) {
  if (!(await canManagePeriod(session, locationId))) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ACCESS_DENIED", entity: "AttendancePeriod", meta: { permission: "attendance.lock", locationId } }).catch(() => undefined);
    throw new ApiError(403, locationId ? "You cannot manage the attendance lock for this plant" : "You cannot manage the attendance lock for the whole company");
  }
}

function findPeriod(client: Client, companyId: string, month: string, locationId: string | null) {
  return client.attendancePeriod.findFirst({ where: { companyId, month, locationId } });
}

async function scopeName(client: Client, companyId: string, locationId: string | null) {
  return locationId ? (await client.location.findFirst({ where: { id: locationId, companyId }, select: { name: true } }))?.name ?? "Plant" : "Whole company";
}

/** Write the period event and an audit row with the old and new status. */
async function recordTransition(tx: Tx, input: { period: Pick<AttendancePeriod, "id" | "companyId" | "month" | "locationId">; from: AttendancePeriodStatus; to: AttendancePeriodStatus; action: string; userId: string; departmentId?: string | null; reason?: string | null; meta?: Record<string, unknown> }) {
  await tx.attendancePeriodEvent.create({ data: { periodId: input.period.id, action: input.action, userId: input.userId, departmentId: input.departmentId ?? null, reason: input.reason ?? null } });
  await writeAudit({
    companyId: input.period.companyId, userId: input.userId, action: `ATTENDANCE_PERIOD_${input.action}`, entity: "AttendancePeriod", entityId: input.period.id,
    meta: { month: input.period.month, locationId: input.period.locationId, from: input.from, to: input.to, ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}), ...(input.reason ? { reason: input.reason } : {}), ...(input.meta ?? {}) },
  }, tx);
}

/** Move a period only if it is still in `from` (guards against a concurrent change). */
async function moveFrom(tx: Tx, period: AttendancePeriod, from: AttendancePeriodStatus, data: Prisma.AttendancePeriodUpdateManyMutationInput) {
  const moved = await tx.attendancePeriod.updateMany({ where: { id: period.id, companyId: period.companyId, status: from }, data });
  if (moved.count !== 1) throw new ApiError(409, "This attendance period changed; reload and try again");
  return tx.attendancePeriod.findUniqueOrThrow({ where: { id: period.id } });
}

const TX = { timeout: 30_000 } as const;

export interface PeriodTarget { month: string; locationId: string | null }

/** HR prepares the month: only from OPEN, only after the month ended, only with no exceptions left. */
export async function preparePeriod(session: LockSession, target: PeriodTarget) {
  const { companyId } = session;
  const { month, locationId } = target;
  await assertLocation(db, companyId, locationId);
  await assertCanManage(session, locationId);
  const settings = await getCompanySettings(companyId);
  if (month >= currentMonth(new Date(), settings.timezone)) throw new ApiError(400, "Attendance can be prepared only after the month has ended");

  return db.$transaction(async (tx) => {
    await serializeMonth(tx, companyId, month);
    const all = await tx.attendancePeriod.findMany({ where: { companyId, month }, select: { id: true, locationId: true } });
    const existing = await findPeriod(tx, companyId, month, locationId);
    const from = existing?.status ?? "OPEN";
    const refused = transitionError("prepare", from);
    if (refused) throw new ApiError(409, refused);
    if (!existing) {
      const conflict = scopeConflict(locationId, all, month);
      if (conflict) throw new ApiError(409, conflict);
    }
    const departments = await requiredDepartments(tx, companyId, month, locationId);
    if (!departments.length) throw new ApiError(409, `Nobody is on the rolls ${locationId ? "of this plant" : "of the company"} in ${month}`);
    const exceptions = await collectExceptions(tx, companyId, month, locationId);
    if (exceptions.total) throw new LockExceptionsError(`Resolve these before preparing ${month}: ${summarizeExceptions(exceptions.counts)}`, exceptions);

    const now = new Date();
    const data = { status: "HR_PREPARED" as const, preparedById: session.sub, preparedAt: now, verificationsJson: [] };
    const period = existing ? await moveFrom(tx, existing, "OPEN", data) : await tx.attendancePeriod.create({ data: { companyId, month, locationId, ...data } });
    await recordTransition(tx, { period, from, to: "HR_PREPARED", action: "PREPARED", userId: session.sub, meta: { departments: departments.length } });
    return period;
  }, TX);
}

/** One department signs off the prepared month. */
export async function verifyDepartment(session: LockSession, target: PeriodTarget & { departmentId: string | null; note?: string | null }) {
  const { companyId } = session;
  const { month, locationId } = target;
  const note = target.note?.trim() || null;
  await assertLocation(db, companyId, locationId);
  const canManage = await canManagePeriod(session, locationId);

  return db.$transaction(async (tx) => {
    await serializeMonth(tx, companyId, month);
    const period = await findPeriod(tx, companyId, month, locationId);
    if (!period) throw new ApiError(409, "HR has not prepared this month yet");
    const refused = transitionError("verify", period.status);
    if (refused) throw new ApiError(409, refused);
    const departments = await requiredDepartments(tx, companyId, month, locationId);
    const dept = departments.find((d) => d.id === target.departmentId);
    if (!dept) throw new ApiError(404, "This department has nobody on the rolls in this period");
    const verifications = readVerifications(period.verificationsJson);
    if (verifications.some((v) => v.departmentId === dept.id)) throw new ApiError(409, `${dept.name} has already signed off`);
    const capacity = (await verifyCapacities(tx, session, month, locationId, [dept], canManage)).get(dept.id);
    if (!capacity) throw new ApiError(403, "Only the department head, a manager of everyone in it, or HR can sign off this department");
    if (capacity === "ON_BEHALF" && (!note || note.length < 5)) throw new ApiError(400, "Add a note (at least 5 characters) when signing off on behalf of a department");

    const next = [...verifications, { departmentId: dept.id, userId: session.sub, at: new Date().toISOString(), note }];
    const to = statusAfterVerify(departments.map((d) => d.id), next);
    const updated = await moveFrom(tx, period, "HR_PREPARED", { status: to, verificationsJson: next as unknown as Prisma.InputJsonArray });
    await recordTransition(tx, { period: updated, from: period.status, to, action: "VERIFIED", userId: session.sub, departmentId: dept.id, reason: note, meta: { capacity, remaining: missingDepartments(departments.map((d) => d.id), next).length } });
    return updated;
  }, TX);
}

/** HR asks for the lock: every department signed, no exceptions; opens an ATTENDANCE_LOCK approval. */
export async function requestLock(session: LockSession, target: PeriodTarget) {
  const { companyId } = session;
  const { month, locationId } = target;
  await assertLocation(db, companyId, locationId);
  await assertCanManage(session, locationId);

  return db.$transaction(async (tx) => {
    await serializeMonth(tx, companyId, month);
    const period = await findPeriod(tx, companyId, month, locationId);
    if (!period) throw new ApiError(409, "HR has not prepared this month yet");
    const refused = transitionError("request-lock", period.status);
    if (refused) throw new ApiError(409, refused);
    const departments = await requiredDepartments(tx, companyId, month, locationId);
    const missing = missingDepartments(departments.map((d) => d.id), readVerifications(period.verificationsJson));
    if (missing.length) throw new ApiError(409, `Waiting for sign-off from: ${departments.filter((d) => missing.includes(d.id)).map((d) => d.name).join(", ")}`);
    const exceptions = await collectExceptions(tx, companyId, month, locationId);
    if (exceptions.total) throw new LockExceptionsError(`New exceptions appeared since the month was prepared: ${summarizeExceptions(exceptions.counts)}`, exceptions);

    const approval = await startApproval(tx, {
      companyId, module: "ATTENDANCE_LOCK", entityType: "AttendancePeriod", entityId: period.id,
      title: `Lock attendance ${month} (${await scopeName(tx, companyId, locationId)})`,
      requesterUserId: session.sub, locationId, departmentId: null,
    });
    const updated = await moveFrom(tx, period, "DEPT_VERIFIED", { status: "LOCK_REQUESTED", requestedById: session.sub, requestedAt: new Date(), approvalRequestId: approval.id });
    await recordTransition(tx, { period: updated, from: "DEPT_VERIFIED", to: "LOCK_REQUESTED", action: "LOCK_REQUESTED", userId: session.sub, meta: { approvalRequestId: approval.id } });
    return { period: updated, approval };
  }, TX);
}

/** HR asks to reopen a locked month, with a reason; opens an ATTENDANCE_UNLOCK approval. */
export async function requestUnlock(session: LockSession, target: PeriodTarget & { reason: string }) {
  const { companyId } = session;
  const { month, locationId } = target;
  const reason = target.reason.trim();
  if (reason.length < 10) throw new ApiError(400, "Give a reason of at least 10 characters for unlocking");
  await assertLocation(db, companyId, locationId);
  await assertCanManage(session, locationId);

  return db.$transaction(async (tx) => {
    await serializeMonth(tx, companyId, month);
    const period = await findPeriod(tx, companyId, month, locationId);
    if (!period) throw new ApiError(409, "Only a locked month can be unlocked");
    const refused = transitionError("request-unlock", period.status);
    if (refused) throw new ApiError(409, refused);
    const blocked = payrollUnlockBlock(await tx.payrollRun.findUnique({ where: { companyId_month: { companyId, month } }, select: { status: true, approvedAt: true, paidAt: true } }), month);
    if (blocked) throw new ApiError(409, blocked);

    const approval = await startApproval(tx, {
      companyId, module: "ATTENDANCE_UNLOCK", entityType: "AttendancePeriod", entityId: period.id,
      title: `Unlock attendance ${month} (${await scopeName(tx, companyId, locationId)}): ${reason}`,
      requesterUserId: session.sub, locationId, departmentId: null,
    });
    const updated = await moveFrom(tx, period, "LOCKED", { approvalRequestId: approval.id });
    await recordTransition(tx, { period: updated, from: "LOCKED", to: "LOCKED", action: "UNLOCK_REQUESTED", userId: session.sub, reason, meta: { approvalRequestId: approval.id } });
    return { period: updated, approval };
  }, TX);
}

// ---------------------------------------------------------------- approval outcomes

type Outcome = "APPROVED" | "REJECTED" | "CANCELLED";

/** The request's period, locked: month serialisation first (same order as the actions), then the row. */
async function periodOfRequest(tx: Tx, request: ApprovalRequest): Promise<AttendancePeriod | null> {
  if (request.entityType !== "AttendancePeriod") return null;
  const found = await tx.attendancePeriod.findFirst({ where: { id: request.entityId, companyId: request.companyId }, select: { id: true, month: true } });
  if (!found) return null;
  await serializeMonth(tx, request.companyId, found.month);
  await tx.$queryRaw`SELECT id FROM AttendancePeriod WHERE id = ${found.id} FOR UPDATE`;
  return tx.attendancePeriod.findUniqueOrThrow({ where: { id: found.id } });
}

async function actorOf(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision: outcome }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
  return { userId: action?.actorUserId ?? request.requesterUserId ?? "system", comment: action?.comment ?? null };
}

/** ATTENDANCE_LOCK finished: approved → LOCKED; rejected or cancelled → back to DEPT_VERIFIED. */
export async function applyLockOutcome(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const period = await periodOfRequest(tx, request);
  const current = period && period.approvalRequestId === request.id && period.status === "LOCK_REQUESTED";
  if (!current) {
    if (outcome === "APPROVED") throw new ApiError(409, "This attendance period is no longer waiting for this lock approval");
    return;
  }
  const actor = await actorOf(tx, request, outcome);
  if (outcome !== "APPROVED") {
    const updated = await moveFrom(tx, period, "LOCK_REQUESTED", { status: "DEPT_VERIFIED" });
    await recordTransition(tx, { period: updated, from: "LOCK_REQUESTED", to: "DEPT_VERIFIED", action: outcome === "REJECTED" ? "LOCK_REJECTED" : "LOCK_CANCELLED", userId: actor.userId, reason: actor.comment, meta: { approvalRequestId: request.id } });
    return;
  }
  // Wait for in-flight attendance writes of the month; later ones see LOCKED.
  await lockKey(tx, attendanceLockKey(period.companyId, period.month));
  const exceptions = await collectExceptions(tx, period.companyId, period.month, period.locationId);
  if (exceptions.total) throw new ApiError(409, `New attendance exceptions appeared after the lock was requested (${summarizeExceptions(exceptions.counts)}); reject this request so HR can resolve them`);
  const updated = await moveFrom(tx, period, "LOCK_REQUESTED", { status: "LOCKED", lockedById: actor.userId, lockedAt: new Date() });
  await recordTransition(tx, { period: updated, from: "LOCK_REQUESTED", to: "LOCKED", action: "LOCKED", userId: actor.userId, reason: actor.comment, meta: { approvalRequestId: request.id } });
}

/** ATTENDANCE_UNLOCK finished: approved → HR_PREPARED with sign-offs cleared; otherwise it stays LOCKED. */
export async function applyUnlockOutcome(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const period = await periodOfRequest(tx, request);
  const current = period && period.approvalRequestId === request.id && period.status === "LOCKED";
  if (!current) {
    if (outcome === "APPROVED") throw new ApiError(409, "This attendance period is no longer waiting for this unlock approval");
    return;
  }
  const actor = await actorOf(tx, request, outcome);
  if (outcome !== "APPROVED") {
    await recordTransition(tx, { period, from: "LOCKED", to: "LOCKED", action: outcome === "REJECTED" ? "UNLOCK_REJECTED" : "UNLOCK_CANCELLED", userId: actor.userId, reason: actor.comment, meta: { approvalRequestId: request.id } });
    return;
  }
  // Serialise with payroll claiming the month, then re-check it.
  await lockKey(tx, periodLockKey(period.companyId, period.month));
  await lockKey(tx, attendanceLockKey(period.companyId, period.month));
  const blocked = payrollUnlockBlock(await tx.payrollRun.findUnique({ where: { companyId_month: { companyId: period.companyId, month: period.month } }, select: { status: true, approvedAt: true, paidAt: true } }), period.month);
  if (blocked) throw new ApiError(409, blocked);
  const updated = await moveFrom(tx, period, "LOCKED", {
    status: "HR_PREPARED", verificationsJson: [], lockedAt: null, lockedById: null, requestedAt: null, requestedById: null, unlockCount: { increment: 1 },
  });
  await recordTransition(tx, { period: updated, from: "LOCKED", to: "HR_PREPARED", action: "UNLOCKED", userId: actor.userId, reason: actor.comment, meta: { approvalRequestId: request.id, unlockCount: updated.unlockCount } });
}

// ---------------------------------------------------------------- row writes

/**
 * The month ("YYYY-MM") when an employee's day falls in a LOCKED attendance
 * period (company-wide, or the employee's plant), else null. The same rule as
 * the database guard; routes call it to refuse early with a clear message.
 */
export async function lockedAttendanceMonth(client: Pick<Tx, "employee" | "attendancePeriod">, companyId: string, employeeId: string, date: Date): Promise<string | null> {
  const month = date.toISOString().slice(0, 7);
  const employee = await client.employee.findFirst({ where: { id: employeeId, companyId }, select: { locationId: true } });
  const locked = await client.attendancePeriod.findFirst({
    where: { companyId, month, status: "LOCKED", OR: [{ locationId: null }, ...(employee?.locationId ? [{ locationId: employee.locationId }] : [])] },
    select: { id: true },
  });
  return locked ? month : null;
}

/** The 409 text for a locked month (same wording as the API's mapping of the database refusal). */
export function attendanceLockedMessage(month: string) {
  return `Attendance for ${month} is locked. Ask HR to request an unlock first.`;
}

/** Throw 409 when the employee's day is in a locked attendance month. */
export async function assertAttendanceOpen(client: Pick<Tx, "employee" | "attendancePeriod">, companyId: string, employeeId: string, date: Date) {
  const month = await lockedAttendanceMonth(client, companyId, employeeId, date);
  if (month) throw new ApiError(409, attendanceLockedMessage(month));
}

// ---------------------------------------------------------------- payroll

/**
 * Why payroll for `month` may not run yet, or null. Only when the company
 * turned on `attendanceLockRequired`: the month's company-wide period must be
 * LOCKED, or every plant with employees in the run must have a LOCKED plant
 * period (employees without a plant then need the company-wide lock).
 */
export async function payrollLockBlock(client: Client, companyId: string, month: string): Promise<string | null> {
  const settings = await client.companySettings.findUnique({ where: { companyId }, select: { attendanceLockRequired: true } });
  if (!settings?.attendanceLockRequired) return null;
  const periods = await client.attendancePeriod.findMany({ where: { companyId, month }, select: { locationId: true, status: true } });
  const companyWide = periods.find((p) => p.locationId === null);
  if (companyWide) return companyWide.status === "LOCKED" ? null : `Lock attendance for ${month} before running payroll (currently: ${PERIOD_STATUS_LABELS[companyWide.status]})`;
  if (!periods.length) return `Lock attendance for ${month} before running payroll (Attendance → Lock month)`;
  const locked = new Set(periods.filter((p) => p.status === "LOCKED").map((p) => p.locationId));
  const plants = await client.employee.groupBy({ by: ["locationId"], where: rosterWhere(companyId, month, null), _count: { _all: true } });
  const withoutPlant = plants.find((p) => p.locationId === null);
  if (withoutPlant) return `${withoutPlant._count._all} employee(s) in the ${month} payroll have no plant; lock attendance for the whole company instead`;
  const missing = plants.filter((p) => !locked.has(p.locationId)).map((p) => p.locationId as string);
  if (!missing.length) return null;
  const names = await client.location.findMany({ where: { companyId, id: { in: missing } }, select: { name: true }, orderBy: { name: "asc" } });
  return `Lock attendance for ${month} at every plant before running payroll; not locked yet: ${names.map((n) => n.name).join(", ")}`;
}
