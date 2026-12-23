import type { EmployeeStatus, Prisma, SeparationStage, SeparationType } from "@prisma/client";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { getCompanySettings } from "./attendance";
import { addCalendarDays, dateOnlyInTimeZone, parseDateOnly } from "./utils";

/**
 * Employee lifecycle: the status people see (Live, Notice, Resigned...),
 * derived from Employee.status plus the employee's open or latest separation.
 * Employee.status itself stays ACTIVE / ON_LEAVE / SUSPENDED / EXITED.
 *
 * Mapping (one open separation per employee is enforced by the database):
 *
 *   Not EXITED
 *     open ABSCONDING case (any open stage)      -> Absconding
 *     open RESIGNATION, stage REQUESTED          -> Resigned (awaiting approval)
 *     open separation of any other type, NOTICE  -> Notice
 *     anything else (incl. an HR-initiated case
 *     still awaiting approval, or a rehire)      -> Live
 *   EXITED
 *     latest RELIEVED/CLOSED separation by type:
 *       TERMINATION, ABSCONDING                  -> Terminated
 *       RETIREMENT                               -> Retired
 *       RESIGNATION, END_OF_CONTRACT, MUTUAL     -> Relieved
 *       DEATH                                    -> Left
 *     no relieved separation (direct exit)       -> Left
 */
export const LIFECYCLES = ["Live", "Notice", "Resigned", "Relieved", "Left", "Absconding", "Terminated", "Retired"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];

export const OPEN_STAGES: SeparationStage[] = ["REQUESTED", "NOTICE"];
export const DONE_STAGES: SeparationStage[] = ["RELIEVED", "CLOSED"];

export function isLifecycle(value: unknown): value is Lifecycle {
  return typeof value === "string" && (LIFECYCLES as readonly string[]).includes(value);
}

type SeparationLike = { type: SeparationType; stage: SeparationStage; actualLastDay?: Date | null; createdAt?: Date | null };

const EXITED_BY_TYPE: Record<SeparationType, Lifecycle> = {
  TERMINATION: "Terminated",
  ABSCONDING: "Terminated",
  RETIREMENT: "Retired",
  RESIGNATION: "Relieved",
  END_OF_CONTRACT: "Relieved",
  MUTUAL: "Relieved",
  DEATH: "Left",
};

export function lifecycleStatus(employee: { status: EmployeeStatus }, separation?: SeparationLike | null): Lifecycle {
  if (employee.status === "EXITED") {
    return separation && DONE_STAGES.includes(separation.stage) ? EXITED_BY_TYPE[separation.type] : "Left";
  }
  if (!separation || !OPEN_STAGES.includes(separation.stage)) return "Live";
  if (separation.type === "ABSCONDING") return "Absconding";
  if (separation.stage === "NOTICE") return "Notice";
  return separation.type === "RESIGNATION" ? "Resigned" : "Live";
}

/** The separation that decides the lifecycle: the open one, else the latest relieved/closed one. */
export function pickSeparation<S extends SeparationLike>(separations: S[]): S | null {
  const open = separations.find((s) => OPEN_STAGES.includes(s.stage));
  if (open) return open;
  const time = (s: S) => (s.actualLastDay ?? s.createdAt ?? new Date(0)).getTime();
  return separations.filter((s) => DONE_STAGES.includes(s.stage)).sort((a, b) => time(b) - time(a) || (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))[0] ?? null;
}

type SeparationClient = Pick<Prisma.TransactionClient, "separation">;

/** Lifecycle of each employee, by id. */
export async function lifecycleMap(client: SeparationClient, employees: { id: string; status: EmployeeStatus }[]): Promise<Map<string, Lifecycle>> {
  const result = new Map<string, Lifecycle>();
  if (!employees.length) return result;
  const rows = await client.separation.findMany({
    where: { employeeId: { in: employees.map((e) => e.id) }, stage: { in: [...OPEN_STAGES, ...DONE_STAGES] } },
    select: { employeeId: true, type: true, stage: true, actualLastDay: true, createdAt: true },
  });
  const byEmployee = new Map<string, typeof rows>();
  for (const row of rows) byEmployee.set(row.employeeId, [...(byEmployee.get(row.employeeId) ?? []), row]);
  for (const employee of employees) result.set(employee.id, lifecycleStatus(employee, pickSeparation(byEmployee.get(employee.id) ?? [])));
  return result;
}

/**
 * Employee where-fragment for a lifecycle filter. For EXITED people it uses
 * any relieved separation; after a rehire and a second exit the older
 * separation can still match (rare; the row's own lifecycle is exact).
 */
export function lifecycleWhere(lifecycle: Lifecycle): Prisma.EmployeeWhereInput {
  const open = { in: OPEN_STAGES };
  const done = { in: DONE_STAGES };
  const types = (l: Lifecycle) => (Object.keys(EXITED_BY_TYPE) as SeparationType[]).filter((t) => EXITED_BY_TYPE[t] === l);
  switch (lifecycle) {
    case "Absconding":
      return { status: { not: "EXITED" }, separations: { some: { stage: open, type: "ABSCONDING" } } };
    case "Notice":
      return { status: { not: "EXITED" }, separations: { some: { stage: "NOTICE", type: { not: "ABSCONDING" } } } };
    case "Resigned":
      return { status: { not: "EXITED" }, separations: { some: { stage: "REQUESTED", type: "RESIGNATION" } } };
    case "Live":
      return { status: { not: "EXITED" }, separations: { none: { stage: open, OR: [{ type: { in: ["ABSCONDING", "RESIGNATION"] } }, { stage: "NOTICE" }] } } };
    case "Left":
      return { status: "EXITED", OR: [{ separations: { none: { stage: done } } }, { separations: { some: { stage: done, type: "DEATH" } } }] };
    default:
      return { status: "EXITED", separations: { some: { stage: done, type: { in: types(lifecycle) } } } };
  }
}

// ---------- Notice date maths (calendar dates stored at UTC midnight) ----------

const DAY = 86_400_000;
/** Whole calendar days from a to b (b - a). */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / DAY);
}

/** Waiver clamped to 0..noticeDays. */
function clampWaiver(noticeDays: number, waived: number) {
  return Math.min(Math.max(0, Math.trunc(waived)), Math.max(0, Math.trunc(noticeDays)));
}

/**
 * Last day of the full notice: start + noticeDays - 1 (the start day counts).
 * With no notice it is the day before the start.
 */
export function fullNoticeEnd(noticeStart: Date, noticeDays: number): Date {
  return addCalendarDays(noticeStart, Math.max(0, Math.trunc(noticeDays)) - 1);
}

/**
 * Expected last working day: start + noticeDays - 1 - waived, never before
 * the notice start (a fully waived notice ends on the day it starts).
 */
export function expectedLastDay(noticeStart: Date, noticeDays: number, waived = 0): Date {
  const day = addCalendarDays(fullNoticeEnd(noticeStart, noticeDays), -clampWaiver(noticeDays, waived));
  return day.getTime() < noticeStart.getTime() ? noticeStart : day;
}

/**
 * Notice days not served and not waived:
 * max(0, (start + noticeDays - 1) - actualLastDay - waived).
 * The waiver is counted once (expectedLastDay already subtracts it, so this
 * equals max(0, expectedLastDay - actualLastDay) whenever notice remains).
 */
export function noticeShortfallDays(input: { noticeStart: Date | null; noticeDays: number; waived?: number; actualLastDay: Date | null }): number {
  if (!input.noticeStart || !input.actualLastDay) return 0;
  const unserved = daysBetween(input.actualLastDay, fullNoticeEnd(input.noticeStart, input.noticeDays));
  return Math.max(0, unserved - clampWaiver(input.noticeDays, input.waived ?? 0));
}

// ---------- Status history ----------

type HistoryClient = Pick<Prisma.TransactionClient, "employeeStatusHistory" | "separation">;

/**
 * Write one EmployeeStatusHistory row. Called on every Employee.status change
 * and on lifecycle-only changes (notice started, resignation withdrawn), where
 * fromStatus equals toStatus. Without `lifecycle` it is derived from the
 * employee's separations as they are in this transaction.
 */
export async function recordStatusChange(tx: HistoryClient, input: {
  companyId: string;
  employeeId: string;
  fromStatus: EmployeeStatus | null;
  toStatus: EmployeeStatus;
  effectiveOn: Date;
  reason?: string | null;
  changedById?: string | null;
  lifecycle?: Lifecycle;
}) {
  let lifecycle = input.lifecycle;
  if (!lifecycle) {
    const rows = await tx.separation.findMany({
      where: { employeeId: input.employeeId, stage: { in: [...OPEN_STAGES, ...DONE_STAGES] } },
      select: { type: true, stage: true, actualLastDay: true, createdAt: true },
    });
    lifecycle = lifecycleStatus({ status: input.toStatus }, pickSeparation(rows));
  }
  return tx.employeeStatusHistory.create({
    data: {
      companyId: input.companyId, employeeId: input.employeeId, fromStatus: input.fromStatus, toStatus: input.toStatus,
      lifecycle, effectiveOn: input.effectiveOn, reason: input.reason?.slice(0, 500) ?? null, changedById: input.changedById ?? null,
    },
  });
}

// ---------- Exit (shared by the employees routes and separations) ----------

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** Today in the company's time zone. */
export async function companyDay(companyId: string, client?: Pick<Prisma.TransactionClient, "company">): Promise<Date> {
  return dateOnlyInTimeZone(new Date(), (await getCompanySettings(companyId, client)).timezone);
}

/**
 * The last working day of an exit: the requested date or today (company
 * time zone), never after today and never before the joining date.
 */
export async function lastWorkingDay(companyId: string, dateOfJoining: Date, requested?: string | Date | null) {
  const today = await companyDay(companyId);
  const day = requested instanceof Date ? requested : requested ? parseDateOnly(requested) : today;
  if (!day) throw new ApiError(400, "Date must be in YYYY-MM-DD format");
  if (day.getTime() > today.getTime()) throw new ApiError(400, "Last working day cannot be after today");
  if (isoDay(day) < isoDay(dateOfJoining)) throw new ApiError(400, "Last working day cannot be before the date of joining");
  return day;
}

type ExitClient = Pick<Prisma.TransactionClient, "user" | "employee" | "auditLog" | "employeeStatusHistory" | "separation" | "$queryRaw">;
type ExitSubject = { id: string; userId: string | null; status: EmployeeStatus; user?: { role: string; isActive: boolean } | null };
type Actor = { sub: string; employeeId?: string | null };

/** Nobody exits their own record, and the last active administrator stays. */
export async function assertExitAllowed(tx: Pick<Prisma.TransactionClient, "user">, companyId: string, employee: ExitSubject, actor: Actor) {
  if (employee.userId === actor.sub || (actor.employeeId && employee.id === actor.employeeId)) {
    throw new ApiError(403, "You cannot exit your own record; ask another administrator");
  }
  if (employee.user?.role === "ADMIN" && employee.user.isActive) {
    const admins = await tx.user.count({ where: { companyId, role: "ADMIN", isActive: true } });
    if (admins <= 1) throw new ApiError(400, "At least one active administrator is required");
  }
}

/**
 * Side effects of an employee leaving, after their row was set to EXITED:
 * the login is deactivated and its sessions revoked (tokenVersion bump), the
 * status change is recorded and EMPLOYEE_EXITED is audited.
 */
export async function applyExitEffects(tx: ExitClient, input: {
  companyId: string; actorUserId: string; employee: ExitSubject; lastDay: Date;
  reason?: string | null; lifecycle?: Lifecycle; auditMeta?: Record<string, unknown>;
}) {
  const { employee } = input;
  if (employee.userId) await tx.user.update({ where: { id: employee.userId }, data: { isActive: false, tokenVersion: { increment: 1 } } });
  await recordStatusChange(tx, {
    companyId: input.companyId, employeeId: employee.id, fromStatus: employee.status, toStatus: "EXITED",
    effectiveOn: input.lastDay, reason: input.reason ?? "Exited", changedById: input.actorUserId, lifecycle: input.lifecycle,
  });
  await writeAudit({ companyId: input.companyId, userId: input.actorUserId, action: "EMPLOYEE_EXITED", entity: "Employee", entityId: employee.id,
    meta: { lastWorkingDay: isoDay(input.lastDay), previousStatus: employee.status, ...input.auditMeta } }, tx);
}

/**
 * Exit an employee inside the caller's transaction: lock the row, refuse
 * an exited employee, a self-exit and the last administrator, then set
 * EXITED + dateOfLeaving and apply the exit effects. The caller has already
 * validated `lastDay` with lastWorkingDay().
 */
export async function exitEmployee(tx: ExitClient, input: {
  companyId: string; actor: Actor; employeeId: string; lastDay: Date;
  reason?: string | null; lifecycle?: Lifecycle; auditMeta?: Record<string, unknown>;
}) {
  await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${input.employeeId} FOR UPDATE`;
  const employee = await tx.employee.findFirst({ where: { id: input.employeeId, companyId: input.companyId }, include: { user: true } });
  if (!employee) throw new ApiError(404, "Employee not found");
  if (employee.status === "EXITED") throw new ApiError(400, "This employee has already exited");
  await assertExitAllowed(tx, input.companyId, employee, input.actor);
  const updated = await tx.employee.update({ where: { id: employee.id }, data: { status: "EXITED", dateOfLeaving: input.lastDay } });
  await applyExitEffects(tx, { companyId: input.companyId, actorUserId: input.actor.sub, employee, lastDay: input.lastDay, reason: input.reason, lifecycle: input.lifecycle, auditMeta: input.auditMeta });
  return updated;
}

/** An open separation must be relieved or withdrawn from Separations, not bypassed. */
export async function assertNoOpenSeparation(tx: SeparationClient, employeeId: string) {
  const open = await tx.separation.findFirst({ where: { employeeId, stage: { in: OPEN_STAGES } }, select: { type: true, stage: true } });
  if (open) throw new ApiError(409, "This employee has an open separation; relieve or withdraw it from Separations instead");
}
