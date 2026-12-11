import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { aggregateLateMonth, computePayroll, paidHalfDayFraction, isPayrollWorkingDay, type SalaryComponent } from "@/lib/rules";
import { addCalendarDays, currentMonth, monthEnd, monthStart, weekStart } from "@/lib/utils";
import { monthSchema } from "@/lib/validation";
import { logError } from "@/lib/logger";
import { z } from "zod";

const runSchema = z.object({ month: monthSchema });

type AttendanceRow = { employeeId: string; date: Date; status: string; lateMinutes: number; workedMinutes: number; otMinutes: number };
type OtRow = { id: string; employeeId: string; date: Date; actualMinutes: number; multiplier: unknown; status: string };

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Run id is required");
  const run = await db.payrollRun.findFirst({ where: { id, companyId: session.companyId } });
  if (!run) return jsonError("Payroll run not found", 404);
  // A PROCESSING run is stale only when its heartbeat (updatedAt, refreshed
  // as processing progresses) has been quiet for 30 minutes.
  const lastActivity = run.updatedAt ?? run.createdAt;
  const staleProcessing = run.status === "PROCESSING" && Date.now() - lastActivity.getTime() > 30 * 60 * 1000;
  if (!(["DRAFT", "FAILED"].includes(run.status) || staleProcessing)) {
    return jsonError("Only draft, failed, or stale processing runs can be deleted", 409);
  }
  const deleted = await db.$transaction(async (tx) => {
    const result = await tx.payrollRun.deleteMany({ where: { id, companyId: session.companyId, status: run.status, updatedAt: run.updatedAt } });
    if (result.count === 1) await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PAYROLL_RUN_DELETED", entity: "PayrollRun", entityId: id, metaJson: { month: run.month, status: run.status } } });
    return result;
  });
  if (deleted.count !== 1) return jsonError("Payroll run changed; reload and try again", 409);
  return Response.json({ ok: true });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = runSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Month must be a valid YYYY-MM value");
  const month = parsed.data.month;
  const initialSettings = await getCompanySettings(session.companyId);
  if (month >= currentMonth(new Date(), initialSettings.timezone)) {
    return jsonError("Payroll can only be run after the month has ended");
  }

  const existing = await db.payrollRun.findUnique({ where: { companyId_month: { companyId: session.companyId, month } } });
  if (existing) {
    // A PROCESSING run whose heartbeat went quiet for 30 minutes is assumed
    // crashed (its payslips only commit in the final transaction); clear it
    // so HR can retry instead of being blocked forever.
    const lastActivity = existing.updatedAt ?? existing.createdAt;
    const stale = existing.status === "PROCESSING" && Date.now() - lastActivity.getTime() > 30 * 60 * 1000;
    if (!stale) return jsonError(`Payroll for ${month} already exists (status: ${existing.status})`, 409);
    const deleted = await db.payrollRun.deleteMany({ where: { id: existing.id, status: "PROCESSING", updatedAt: existing.updatedAt } });
    if (deleted.count !== 1) return jsonError("Payroll run changed; reload and try again", 409);
  }

  const run = await db.payrollRun.create({ data: { companyId: session.companyId, month, status: "PROCESSING" } });
  const start = monthStart(month);
  const end = monthEnd(month);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));

  try {
    // Read settings and every input from one PostgreSQL snapshot. Period
    // guards prevent edits to attendance/leave/OT once PROCESSING is claimed.
    const { settings, employees, existingAttendance, overtime, leaves, holidays } = await db.$transaction(async (tx) => {
      const settings = await getCompanySettings(session.companyId, tx);
      const payableStatuses = settings.otRules.requirePreApproval ? ["APPROVED"] : ["AUTO_DRAFT", "APPROVED"];
      const [employees, existingAttendance, overtime, leaves, holidays] = await Promise.all([
      tx.employee.findMany({
        where: {
          companyId: session.companyId,
          dateOfJoining: { lte: end },
          OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: start } }],
        },
        include: { salary: { include: { structure: true } }, defaultShift: true },
        orderBy: { employeeCode: "asc" },
      }),
      tx.attendanceRecord.findMany({
        where: { companyId: session.companyId, date: { gte: start, lte: end } },
        select: { employeeId: true, date: true, status: true, lateMinutes: true, workedMinutes: true, otMinutes: true },
      }),
      tx.overtimeLog.findMany({
        where: { companyId: session.companyId, date: { gte: start, lte: end }, status: { in: payableStatuses as never } },
        orderBy: [{ employeeId: "asc" }, { date: "asc" }],
        select: { id: true, employeeId: true, date: true, actualMinutes: true, multiplier: true, status: true },
      }),
      tx.leaveRequest.findMany({
        where: {
          employee: { companyId: session.companyId }, status: "APPROVED",
          startDate: { lte: end }, endDate: { gte: start },
        },
        include: { leaveType: { select: { name: true, isPaid: true } } },
      }),
      tx.holiday.findMany({ where: { companyId: session.companyId, date: { gte: start, lte: end } }, select: { date: true, isPaid: true } }),
      ]);
      return { settings, employees, existingAttendance, overtime, leaves, holidays };
    }, { isolationLevel: "RepeatableRead", timeout: 30_000 });

    // Never apply a salary to dates before its declared effective date. The
    // current model cannot prorate a mid-month change or reconstruct an old
    // salary, so fail closed instead of silently generating wrong payslips.
    const missingHistory = employees.filter((employee) => {
      if (!employee.salary) return false;
      const joined = new Date(Date.UTC(employee.dateOfJoining.getUTCFullYear(), employee.dateOfJoining.getUTCMonth(), employee.dateOfJoining.getUTCDate()));
      const periodStart = joined > start ? joined : start;
      return employee.salary.effectiveFrom > periodStart;
    });
    if (missingHistory.length) throw new ApiError(409, `Payroll needs verified salary history for ${missingHistory.length} employee(s); current salaries became effective after the payroll period started.`);

    const attendanceByEmployee = new Map<string, AttendanceRow[]>();
    for (const row of existingAttendance as AttendanceRow[]) {
      const list = attendanceByEmployee.get(row.employeeId) ?? [];
      list.push(row); attendanceByEmployee.set(row.employeeId, list);
    }
    const leaveByEmployee = new Map<string, typeof leaves>();
    for (const leave of leaves) {
      const list = leaveByEmployee.get(leave.employeeId) ?? [];
      list.push(leave); leaveByEmployee.set(leave.employeeId, list);
    }
    const otByEmployee = new Map<string, OtRow[]>();
    for (const log of overtime as OtRow[]) {
      const list = otByEmployee.get(log.employeeId) ?? [];
      list.push(log); otByEmployee.set(log.employeeId, list);
    }
    const allHolidaySet = new Set(holidays.map((holiday) => holiday.date.toISOString().slice(0, 10)));
    const holidaysSet = new Set(holidays.filter((holiday) => holiday.isPaid).map((holiday) => holiday.date.toISOString().slice(0, 10)));
    const generatedAttendance: { companyId: string; employeeId: string; date: Date; status: "ABSENT" | "ON_LEAVE" | "HALF_DAY"; notes?: string }[] = [];
    const expectedDays = new Map<string, number>();
    const fullMonthWorkingDays = new Map<string, number>();

    // Materialize every missing working day. This makes dashboard/report absence counts real,
    // while payroll still derives LOP independently from the complete period.
    for (const employee of employees) {
      const rows = attendanceByEmployee.get(employee.id) ?? [];
      const existingDates = new Set(rows.map((row) => row.date.toISOString().slice(0, 10)));
      const employeeLeaves = leaveByEmployee.get(employee.id) ?? [];
      let expected = 0;
      let fullMonthExpected = 0;
      const joined = new Date(Date.UTC(employee.dateOfJoining.getUTCFullYear(), employee.dateOfJoining.getUTCMonth(), employee.dateOfJoining.getUTCDate()));
      for (let day = start; day <= lastDay; day = addCalendarDays(day, 1)) {
        const key = day.toISOString().slice(0, 10);
        if (!isPayrollWorkingDay(day, settings.weekOffDay, employee.defaultShift?.workingDays ?? 6, holidaysSet.has(key))) continue;
        fullMonthExpected++;
        if (day < joined || (employee.dateOfLeaving && day > employee.dateOfLeaving)) continue;
        expected++;
        if (existingDates.has(key)) continue;
        const leave = employeeLeaves.find((item) => item.startDate <= day && item.endDate >= day);
        const status = leave ? (leave.isHalfDay ? "HALF_DAY" : "ON_LEAVE") : "ABSENT";
        const synthetic: AttendanceRow = { employeeId: employee.id, date: day, status, lateMinutes: 0, workedMinutes: 0, otMinutes: 0 };
        rows.push(synthetic);
        generatedAttendance.push({
          companyId: session.companyId, employeeId: employee.id, date: day, status,
          ...(leave ? { notes: `Approved ${leave.leaveType.name}: ${leave.reason}` } : {}),
        });
      }
      expectedDays.set(employee.id, expected);
      fullMonthWorkingDays.set(employee.id, fullMonthExpected);
      attendanceByEmployee.set(employee.id, rows);
    }

    let totalGross = 0;
    let totalNet = 0;
    let totalOt = 0;
    const paidOtByEmployee = new Map<string, { id: string; minutes: number }[]>();
    const payslipData: Prisma.PayslipCreateManyInput[] = [];

    for (const employee of employees) {
      const basic = employee.salary ? Number(employee.salary.basicAmount) : Number(employee.baseSalary);
      const components = (employee.salary?.structure?.componentsJson as unknown as SalaryComponent[] | undefined) ?? [
        { code: "HRA", name: "House Rent Allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 },
        { code: "CONV", name: "Conveyance", type: "EARNING", calcType: "FIXED", value: 1600 },
      ];
      const gross = basic + components.filter((component) => component.type === "EARNING")
        .reduce((sum, component) => sum + (component.calcType === "FIXED" ? component.value : basic * component.value / 100), 0);
      const records = attendanceByEmployee.get(employee.id) ?? [];
      const payableRecords = records.filter((row) => {
        const key = row.date.toISOString().slice(0, 10);
        return isPayrollWorkingDay(row.date, settings.weekOffDay, employee.defaultShift?.workingDays ?? 6, holidaysSet.has(key));
      });
      const fullWorked = payableRecords.filter((row) => ["PRESENT", "LATE", "HOLIDAY"].includes(row.status)).length;
      // Only actually-worked half days count as present: synthetic HALF_DAY
      // rows materialized for half-day leave (workedMinutes = 0) are paid
      // through paidLeaveDays below, and counting both would double-pay.
      const halfWorked = payableRecords.filter((row) => row.status === "HALF_DAY" && row.workedMinutes > 0).length * 0.5;
      const presentDays = fullWorked + halfWorked;
      // Days actually worked (workedMinutes > 0) must not also be paid as
      // leave: a regularization can legitimately overwrite an ON_LEAVE
      // record, and counting both would pay the day twice.
      const workedDateSet = new Set(
        records.filter((row) => row.workedMinutes > 0).map((row) => row.date.toISOString().slice(0, 10)),
      );
      let paidLeaveDays = 0;
      for (const leave of (leaveByEmployee.get(employee.id) ?? []).filter((item) => item.leaveType.isPaid)) {
        if (leave.isHalfDay) {
          const key = leave.startDate.toISOString().slice(0, 10);
          const row = records.find((item) => item.date.toISOString().slice(0, 10) === key);
          // A worked half day and half-day paid leave complement each other.
          if (leave.startDate >= start && leave.startDate <= lastDay) paidLeaveDays += paidHalfDayFraction(row?.status, row?.workedMinutes);
          continue;
        }
        const leaveStart = leave.startDate > start ? leave.startDate : start;
        const leaveEnd = leave.endDate < lastDay ? leave.endDate : lastDay;
        for (let day = leaveStart; day <= leaveEnd; day = addCalendarDays(day, 1)) {
          const key = day.toISOString().slice(0, 10);
          if (day.getUTCDay() !== settings.weekOffDay && !allHolidaySet.has(key) && !workedDateSet.has(key)) paidLeaveDays++;
        }
      }
      const fullExpected = fullMonthWorkingDays.get(employee.id) ?? settings.payrollRules.workingDaysPerMonth;
      const unpaidActualDays = Math.max(0, fullExpected - presentDays - paidLeaveDays);
      // Normalize calendar working days to the company's payroll denominator;
      // this also prorates joiners and leavers without hardcoding 26 days.
      const lopDays = fullExpected > 0
        ? Math.round((unpaidActualDays * settings.payrollRules.workingDaysPerMonth / fullExpected) * 100) / 100
        : 0;

      const effectiveLate = records.map((row) => Math.max(0, row.lateMinutes - settings.lateRules.graceMinutes));
      const late = aggregateLateMonth(effectiveLate, settings.lateRules, gross / settings.payrollRules.workingDaysPerMonth);

      const logs = otByEmployee.get(employee.id) ?? [];
      let monthUsed = 0;
      const weekUsed = new Map<string, number>();
      const buckets: { minutes: number; multiplier: number }[] = [];
      const paidLogs: { id: string; minutes: number }[] = [];
      for (const log of logs) {
        const weekKey = weekStart(log.date).toISOString().slice(0, 10);
        const usedWeek = weekUsed.get(weekKey) ?? 0;
        const minutes = Math.max(0, Math.min(
          log.actualMinutes,
          settings.otRules.dailyCapHours * 60,
          settings.otRules.weeklyCapHours * 60 - usedWeek,
          settings.otRules.monthlyCapHours * 60 - monthUsed,
        ));
        if (!minutes) continue;
        monthUsed += minutes;
        weekUsed.set(weekKey, usedWeek + minutes);
        buckets.push({ minutes, multiplier: Number(log.multiplier) });
        paidLogs.push({ id: log.id, minutes });
      }
      paidOtByEmployee.set(employee.id, paidLogs);

      const result = computePayroll({
        basic, gross, components, presentDays, paidLeaveDays, lopDays,
        otMinutes: monthUsed, otMultiplier: settings.otRules.weekdayMultiplier, otBuckets: buckets,
        lateDeduction: late.deductionAmount, rules: settings.payrollRules,
      });
      payslipData.push({
        payrollRunId: run.id, employeeId: employee.id, workedDays: result.workedDays,
        paidDays: result.paidDays, lopDays: result.lopDays, grossEarnings: result.grossEarnings,
        otPay: result.otPay, lateDeduction: late.deductionAmount,
        totalDeductions: result.totalDeductions, netPay: result.netPay,
        componentsJson: result as unknown as Prisma.InputJsonObject,
      });
      totalGross += result.grossEarnings;
      totalNet += result.netPay;
      totalOt += result.otPay;
    }

    // Refresh the PROCESSING heartbeat before the final transaction so the
    // 30-minute staleness window measures inactivity, not total run time.
    await db.payrollRun.update({ where: { id: run.id }, data: { status: "PROCESSING" } });

    const finalRun = await db.$transaction(async (tx) => {
      // The database payroll guard permits only this transaction to materialize payroll outputs.
      await tx.$queryRaw`SELECT set_config('hrms.payroll_write', 'on', true)`;
      if (generatedAttendance.length) await tx.attendanceRecord.createMany({ data: generatedAttendance, skipDuplicates: true });
      if (payslipData.length) await tx.payslip.createMany({ data: payslipData });
      const payslips = await tx.payslip.findMany({ where: { payrollRunId: run.id }, select: { id: true, employeeId: true } });
      // Mark OT logs PAID grouped by (payslip, capped minutes) so a month
      // with hundreds of logs needs a handful of UPDATEs, not one per log.
      const otGroups = new Map<string, { payslipId: string; minutes: number; ids: string[] }>();
      for (const payslip of payslips) {
        for (const log of paidOtByEmployee.get(payslip.employeeId) ?? []) {
          const key = `${payslip.id}|${log.minutes}`;
          const group = otGroups.get(key) ?? { payslipId: payslip.id, minutes: log.minutes, ids: [] as string[] };
          group.ids.push(log.id);
          otGroups.set(key, group);
        }
      }
      for (const group of otGroups.values()) {
        await tx.overtimeLog.updateMany({
          where: { id: { in: group.ids } },
          data: { actualMinutes: group.minutes, status: "PAID", payslipId: group.payslipId },
        });
      }
      await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PAYROLL_COMPLETED", entity: "PayrollRun", entityId: run.id, metaJson: { month, employees: payslipData.length, totalNet: Math.round(totalNet) } } });
      return tx.payrollRun.update({
        where: { id: run.id },
        data: {
          status: "COMPLETED", processedById: session.sub, processedAt: new Date(),
          totalsJson: {
            employees: payslipData.length, totalGross: Math.round(totalGross),
            totalNet: Math.round(totalNet), totalOtPay: Math.round(totalOt),
            absencesMaterialized: generatedAttendance.filter((row) => row.status === "ABSENT").length,
            settingsSnapshot: settings as unknown as Prisma.InputJsonObject,
          },
        },
      });
    });

    return Response.json({ run: finalRun, payslips: payslipData.length, totalNet: Math.round(totalNet) });
  } catch (error) {
    logError("payroll", error, { month, companyId: session.companyId });
    await db.payrollRun.update({
      where: { id: run.id },
      data: { status: "FAILED", totalsJson: { error: "Payroll processing failed; review server logs and retry after deleting this failed run." } },
    }).catch(() => undefined);
    if (error instanceof ApiError) return jsonError(error.message, error.status);
    return jsonError("Payroll failed safely; no payslips or overtime payments were committed", 500);
  }
});
