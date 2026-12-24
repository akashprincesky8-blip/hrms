import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import type { PermissionScope } from "@prisma/client";
import { permissionScope, requirePermission, scopeAtLeast } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { monthSchema } from "@/lib/validation";
import { currentMonth } from "@/lib/utils";
import {
  PERIOD_STATUSES, PERIOD_STATUS_LABELS, EXCEPTION_LABELS, LockExceptionsError, canManagePeriod, collectExceptions, missingDepartments,
  payrollUnlockBlock, preparePeriod, readVerifications, requestLock, requestUnlock, requiredDepartments, scopeConflict, transitionError,
  verifyCapacities, verifyDepartment, type VerifyCapacity,
} from "@/lib/attendance-lock";

function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

type Session = Awaited<ReturnType<typeof requireAuth>>;

/**
 * `attendance.verify` decides who may sign off a department other than as
 * its head: signing for a manager's own team needs TEAM, signing on behalf
 * (HR/Admin with attendance.lock) needs PLANT or COMPANY. Defaults (ADMIN/HR
 * COMPANY, MANAGER TEAM) keep every sign-off that was possible before. A
 * department head always signs their own department: that comes from
 * Department.headEmployeeId, not from a role.
 */
function verifyAllowed(capacity: VerifyCapacity, scope: PermissionScope): boolean {
  if (capacity === "HEAD") return true;
  return scopeAtLeast(scope, capacity === "MANAGER" ? "TEAM" : "PLANT");
}

/**
 * `attendance.unlock` for this scope, with the same plant rules as
 * attendance.lock (canManagePeriod): the whole company needs COMPANY and no
 * plant restriction; a plant needs access to that plant (PLANT = the user's
 * own plant).
 */
async function unlockAllowed(session: Session, scope: PermissionScope, locationId: string | null): Promise<boolean> {
  if (scope === "NONE") return false;
  const plants = await plantIdsFor(session);
  if (locationId === null) return scope === "COMPANY" && plants === null;
  if (plants) return plants.includes(locationId);
  if (scope === "COMPANY") return true;
  if (scope !== "PLANT" || !session.employeeId) return false;
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId === locationId;
}

async function peopleNames(companyId: string, userIds: (string | null | undefined)[]) {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (!ids.length) return {} as Record<string, string>;
  const users = await db.user.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } });
  return Object.fromEntries(users.map((u) => [u.id, u.employee ? `${u.employee.firstName} ${u.employee.lastName}`.trim() : u.email])) as Record<string, string>;
}

/**
 * The lock workflow for one month and scope (?month=YYYY-MM&locationId=<plant>;
 * no locationId = the whole company). Visible to holders of attendance.lock,
 * of attendance.verify at TEAM or wider (managers by default) and department
 * heads; people who can only sign off see the
 * departments they may sign and those departments' exceptions.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const { companyId } = session;
  const url = new URL(req.url);
  const settings = await getCompanySettings(companyId);
  const parsedMonth = monthSchema.safeParse(url.searchParams.get("month") ?? previousMonth(currentMonth(new Date(), settings.timezone)));
  if (!parsedMonth.success) return jsonError("Month must be a valid YYYY-MM value");
  const month = parsedMonth.data;
  const locationId = url.searchParams.get("locationId")?.trim() || null;

  const [lockScope, verifyScope, unlockScope] = await Promise.all([
    permissionScope(session, "attendance.lock"), permissionScope(session, "attendance.verify"), permissionScope(session, "attendance.unlock"),
  ]);
  const isHead = session.employeeId ? (await db.department.count({ where: { companyId, headEmployeeId: session.employeeId } })) > 0 : false;
  if (lockScope === "NONE" && !scopeAtLeast(verifyScope, "TEAM") && !isHead) return jsonError("You do not have permission for this action", 403);

  const allowedPlants = await plantIdsFor(session);
  const plants = await db.location.findMany({
    where: { companyId, ...(allowedPlants ? { id: { in: allowedPlants } } : {}) },
    select: { id: true, name: true, code: true, isActive: true }, orderBy: { name: "asc" },
  });
  const location = locationId ? await db.location.findFirst({ where: { id: locationId, companyId }, select: { id: true, name: true } }) : null;
  if (locationId && !location) return jsonError("Plant not found", 404);
  // A user limited to some plants sees only those plants' periods.
  if (locationId && allowedPlants && !allowedPlants.includes(locationId)) return jsonError("You do not have access to that plant", 403);

  const canManage = await canManagePeriod(session, locationId);
  const [period, monthPeriods, departments, payroll, lockSetting] = await Promise.all([
    db.attendancePeriod.findFirst({ where: { companyId, month, locationId }, include: { events: { orderBy: { createdAt: "desc" }, take: 100 } } }),
    db.attendancePeriod.findMany({ where: { companyId, month }, select: { locationId: true, status: true } }),
    requiredDepartments(db, companyId, month, locationId),
    db.payrollRun.findUnique({ where: { companyId_month: { companyId, month } }, select: { status: true, approvedAt: true, paidAt: true } }),
    db.companySettings.findUnique({ where: { companyId }, select: { attendanceLockRequired: true } }),
  ]);
  const capacities = new Map([...(await verifyCapacities(db, session, month, locationId, departments, canManage))].filter(([, capacity]) => verifyAllowed(capacity, verifyScope)));
  const canUnlock = canManage && (await unlockAllowed(session, unlockScope, locationId));
  const visibleDepartments = canManage ? departments : departments.filter((d) => capacities.has(d.id));
  const visibleIds = new Set(visibleDepartments.map((d) => d.id));
  const exceptions = canManage || visibleDepartments.length ? await collectExceptions(db, companyId, month, locationId) : null;
  const items = exceptions ? (canManage ? exceptions.items : exceptions.items.filter((item) => visibleIds.has(item.departmentId))) : [];

  const status = period?.status ?? "OPEN";
  const verifications = readVerifications(period?.verificationsJson);
  const approval = period?.approvalRequestId
    ? await db.approvalRequest.findFirst({ where: { id: period.approvalRequestId, companyId }, select: { id: true, module: true, status: true, title: true, createdAt: true, decidedAt: true } })
    : null;
  const names = await peopleNames(companyId, [
    period?.preparedById, period?.requestedById, period?.lockedById,
    ...verifications.map((v) => v.userId), ...(period?.events ?? []).map((e) => e.userId),
  ]);
  const deptNames = new Map(departments.map((d) => [d.id, d.name]));
  const extraDeptIds = (period?.events ?? []).map((e) => e.departmentId).filter((id): id is string => !!id && !deptNames.has(id));
  if (extraDeptIds.length) {
    for (const d of await db.department.findMany({ where: { companyId, id: { in: extraDeptIds } }, select: { id: true, name: true } })) deptNames.set(d.id, d.name);
  }
  const heads = departments.map((d) => d.headEmployeeId).filter((id): id is string => !!id);
  const headNames = new Map((heads.length ? await db.employee.findMany({ where: { companyId, id: { in: heads } }, select: { id: true, firstName: true, lastName: true } }) : []).map((e) => [e.id, `${e.firstName} ${e.lastName}`.trim()]));
  const pendingUnlock = approval?.module === "ATTENDANCE_UNLOCK" && approval.status === "PENDING";
  const missing = missingDepartments(departments.map((d) => d.id), verifications);

  return Response.json({
    month,
    locationId,
    scopeName: location?.name ?? "Whole company",
    plants,
    viewer: { role: session.role, canManage },
    attendanceLockRequired: lockSetting?.attendanceLockRequired ?? false,
    status,
    statusLabel: PERIOD_STATUS_LABELS[status],
    steps: PERIOD_STATUSES.map((s) => ({ status: s, label: PERIOD_STATUS_LABELS[s] })),
    period: period && {
      id: period.id, status: period.status, unlockCount: period.unlockCount, approvalRequestId: period.approvalRequestId,
      preparedAt: period.preparedAt, preparedBy: period.preparedById ? names[period.preparedById] ?? null : null,
      requestedAt: period.requestedAt, requestedBy: period.requestedById ? names[period.requestedById] ?? null : null,
      lockedAt: period.lockedAt, lockedBy: period.lockedById ? names[period.lockedById] ?? null : null,
    },
    monthPeriods: monthPeriods.map((p) => ({ locationId: p.locationId, name: p.locationId ? plants.find((l) => l.id === p.locationId)?.name ?? "Plant" : "Whole company", status: p.status })),
    conflict: period ? null : scopeConflict(locationId, monthPeriods, month),
    exceptions: {
      items,
      counts: canManage ? exceptions?.counts ?? null : null,
      total: canManage ? exceptions?.total ?? 0 : items.length,
      labels: EXCEPTION_LABELS,
    },
    departments: visibleDepartments.map((d) => {
      const signOff = verifications.find((v) => v.departmentId === d.id) ?? null;
      const capacity = capacities.get(d.id) ?? null;
      return {
        id: d.id, name: d.name, code: d.code, employees: d.employees,
        head: d.headEmployeeId ? headNames.get(d.headEmployeeId) ?? null : null,
        signOff: signOff && { by: names[signOff.userId] ?? "Unknown user", at: signOff.at, note: signOff.note },
        capacity,
        canVerify: status === "HR_PREPARED" && !signOff && !!capacity,
      };
    }),
    pendingDepartments: missing.length,
    approval: approval && { ...approval, link: `/approvals?id=${approval.id}` },
    pendingUnlock,
    payroll: payroll && { status: payroll.status, approved: !!payroll.approvedAt, paid: !!payroll.paidAt },
    can: {
      prepare: canManage && !transitionError("prepare", status) && !(period ? null : scopeConflict(locationId, monthPeriods, month)),
      requestLock: canManage && !transitionError("request-lock", status) && missing.length === 0,
      requestUnlock: canUnlock && !transitionError("request-unlock", status) && !pendingUnlock && !payrollUnlockBlock(payroll, month),
    },
    unlockBlockedBy: status === "LOCKED" ? payrollUnlockBlock(payroll, month) : null,
    events: (period?.events ?? []).map((e) => ({
      id: e.id, action: e.action, by: names[e.userId] ?? "Unknown user", department: e.departmentId ? deptNames.get(e.departmentId) ?? "Department" : null,
      reason: e.reason, createdAt: e.createdAt,
    })),
  });
});

const target = { month: monthSchema, locationId: z.string().trim().max(64).nullish().transform((v) => v || null) };
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("prepare"), ...target }),
  z.object({ action: z.literal("verify"), ...target, departmentId: z.string().trim().max(64).nullish().transform((v) => v || null), note: z.string().trim().max(500).nullish() }),
  z.object({ action: z.literal("request-lock"), ...target }),
  z.object({ action: z.literal("request-unlock"), ...target, reason: z.string().trim().min(10, "Give a reason of at least 10 characters for unlocking").max(500) }),
]);

/**
 * Workflow actions: prepare, verify (department sign-off, attendance.verify
 * unless signing as the department head), request-lock, request-unlock
 * (attendance.unlock in addition to attendance.lock).
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose prepare, verify, request-lock or request-unlock with a month"));
  const body = parsed.data;
  try {
    switch (body.action) {
      case "prepare":
        return Response.json({ period: await preparePeriod(session, body) });
      case "verify": {
        // attendance.verify (see verifyAllowed); the lock library still
        // checks the capacity itself inside its transaction.
        const departments = await requiredDepartments(db, session.companyId, body.month, body.locationId);
        const dept = departments.find((d) => d.id === body.departmentId);
        if (dept) {
          const capacity = (await verifyCapacities(db, session, body.month, body.locationId, [dept], await canManagePeriod(session, body.locationId))).get(dept.id);
          if (capacity && capacity !== "HEAD") await requirePermission(session, "attendance.verify", capacity === "MANAGER" ? "TEAM" : "PLANT");
        }
        return Response.json({ period: await verifyDepartment(session, body) });
      }
      case "request-lock":
        return Response.json(await requestLock(session, body));
      case "request-unlock": {
        const scope = await requirePermission(session, "attendance.unlock", "PLANT");
        if (!(await unlockAllowed(session, scope, body.locationId))) {
          throw new ApiError(403, body.locationId ? "You cannot request an attendance unlock for this plant" : "You cannot request an attendance unlock for the whole company");
        }
        return Response.json(await requestUnlock(session, body));
      }
    }
  } catch (error) {
    if (error instanceof LockExceptionsError) return Response.json({ error: error.message, exceptions: error.exceptions }, { status: error.status });
    throw error;
  }
  throw new ApiError(400, "Unknown action");
});
