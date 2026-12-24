import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { addCalendarDays, currentMonth, dateOnlyInTimeZone, minutesInTimeZone, monthEnd, monthStart } from "@/lib/utils";
import { canCloseOpenCheckIn } from "@/lib/punch-window";
import { remainingLate } from "@/lib/payroll-inputs";
import { parsePagination, paginationMeta, validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { resolveBiometricPolicy } from "@/lib/biometrics";
import { attendanceSuspensions } from "@/lib/attendance-suspension";

export const GET = handle(async (req: Request) => {
  // The shared terminal reads only the signed-in employee's own punch card, so
  // a code + PIN session is accepted here and nowhere else in the data APIs.
  const session = await requireAuth(undefined, { allowCodeSession: true });
  const url = new URL(req.url);
  const [settings, biometricRow] = await Promise.all([
    getCompanySettings(session.companyId),
    db.companySettings.findUnique({ where: { companyId: session.companyId }, select: { biometricJson: true } }),
  ]);
  // The punch card tells the client whether a passkey assertion must be
  // gathered before check-in/check-out when the policy demands one.
  const passkeyRequired = resolveBiometricPolicy(biometricRow?.biometricJson).passkeyRequired;
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const employeeId = url.searchParams.get("employeeId") || undefined;
  // A code + PIN terminal session is always limited to its own card, whatever
  // the account's role: a shared terminal must never open company-wide data.
  const isApprover = session.loginMethod !== "code" && url.searchParams.get("self") !== "1" && ["ADMIN", "HR"].includes(session.role);
  if (employeeId && isApprover) {
    const employee = await db.employee.findFirst({ where: { id: employeeId, companyId: session.companyId }, select: { id: true } });
    if (!employee) return jsonError("Employee not found", 404);
  }
  const page = parsePagination(url, { defaultPageSize: 500, maxPageSize: 1000 });
  if (!page) return jsonError("Invalid page or pageSize");
  const where = {
      companyId: session.companyId, date: { gte: monthStart(month), lte: monthEnd(month) },
      ...(isApprover ? (employeeId ? { employeeId } : {}) : { employeeId: session.employeeId ?? "" }),
    };
  const total = await db.attendanceRecord.count({where});
  const records = await db.attendanceRecord.findMany({
    where,
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } }, shiftType: true,
    },
    orderBy: [{ date: "desc" }, { employeeId: "asc" }], skip: page.skip, take: page.take,
  });
  // The month list may contain other employees or a different month. The
  // punch card must always reflect the signed-in employee's company-local day.
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const todayRecord = session.employeeId ? await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: session.employeeId, date: today },
    include: { shiftType: true },
  }) : null;
  const now = new Date();
  const openCandidate = session.employeeId ? await db.attendanceRecord.findFirst({
    where: {
      companyId: session.companyId, employeeId: session.employeeId,
      date: { in: [today, addCalendarDays(today, -1)] },
      checkInAt: { not: null, gte: new Date(now.getTime() - 36 * 60 * 60 * 1000) }, checkOutAt: null,
    },
    orderBy: { date: "desc" },
    include: { shiftType: true },
  }) : null;
  // Offer OUT only for a check-in the server would still close: yesterday's
  // record only for a night shift inside its grace window (punch-window.ts).
  const openRecord = openCandidate && canCloseOpenCheckIn(
    { date: openCandidate.date, checkInAt: openCandidate.checkInAt, checkOutAt: openCandidate.checkOutAt, shift: openCandidate.shiftType },
    today, now, minutesInTimeZone(now, settings.timezone),
  ) ? openCandidate : null;
  // Disciplinary suspension days in the month, in the same scope as the list:
  // the viewer's own (or the one filtered employee), or company-wide for ADMIN/HR.
  const suspension = await attendanceSuspensions(db, {
    companyId: session.companyId,
    employeeId: isApprover ? (employeeId ?? null) : (session.employeeId ?? null),
    companyWide: isApprover,
    from: monthStart(month), to: monthEnd(month),
  });
  return Response.json({ records: records.map(r => ({ ...r, own: r.employeeId === session.employeeId, remainingLate: remainingLate(r,settings.lateRules.graceMinutes), suspended: suspension.isSuspended(r.employeeId, r.date) })), ...paginationMeta(total,page.page,page.pageSize), month, isApprover, todayRecord, openRecord, today: today.toISOString().slice(0, 10), timezone: settings.timezone, passkeyRequired, suspendedDays: suspension.suspendedDays, suspendedEmployees: suspension.suspendedEmployees });
});
