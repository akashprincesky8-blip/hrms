import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { computePayroll, type SalaryComponent, type PayrollRules } from "@/lib/rules";
import { monthStart, monthEnd } from "@/lib/utils";

const runSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
});

/**
 * POST: run payroll for a month.
 * Aggregates attendance, approved overtime, late marks and unpaid leave
 * for every active employee, then computes payslips with the configured
 * rule engines (India statutory presets or fully global).
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = runSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Month must be in YYYY-MM format");

  const month = parsed.data.month;
  const existing = await db.payrollRun.findUnique({
    where: { companyId_month: { companyId: session.companyId, month } },
  });
  if (existing) return jsonError(`Payroll for ${month} already exists (status: ${existing.status})`);

  const settings = await getCompanySettings(session.companyId);
  const company = await db.company.findUnique({ where: { id: session.companyId } });

  const run = await db.payrollRun.create({
    data: { companyId: session.companyId, month, status: "PROCESSING" },
  });

  const employees = await db.employee.findMany({
    where: { companyId: session.companyId, status: "ACTIVE" },
    include: { salary: { include: { structure: true } }, defaultShift: true },
  });

  let totalGross = 0;
  let totalNet = 0;
  let totalOt = 0;
  const payslipData: {
    payrollRunId: string;
    employeeId: string;
    workedDays: number;
    paidDays: number;
    lopDays: number;
    grossEarnings: number;
    otPay: number;
    lateDeduction: number;
    totalDeductions: number;
    netPay: number;
    componentsJson: Prisma.InputJsonObject;
  }[] = [];

  for (const emp of employees) {
    const basic = emp.salary ? Number(emp.salary.basicAmount) : Number(emp.baseSalary);
    const structureComponents = (emp.salary?.structure?.componentsJson as SalaryComponent[] | undefined) ?? [
      { code: "HRA", name: "House Rent Allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 },
      { code: "CONV", name: "Conveyance", type: "EARNING", calcType: "FIXED", value: 1600 },
    ];
    const gross = basic + structureComponents
      .filter((c) => c.type === "EARNING")
      .reduce((a, c) => a + (c.calcType === "FIXED" ? c.value : (basic * c.value) / 100), 0);

    // Attendance aggregation for the month
    const records = await db.attendanceRecord.findMany({
      where: { employeeId: emp.id, date: { gte: monthStart(month), lte: monthEnd(month) } },
      select: { status: true, lateMinutes: true, workedMinutes: true, otMinutes: true },
    });
    const present = records.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;
    const absent = records.filter((r) => r.status === "ABSENT").length;
    const halfDays = records.filter((r) => r.status === "HALF_DAY").length;
    const unpaidLeaveDays = absent + halfDays * 0.5;

    // Approved OT for the month
    const payableStatuses = settings.otRules.requirePreApproval
      ? ["APPROVED"]
      : ["AUTO_DRAFT", "APPROVED"];
    const otLogs = await db.overtimeLog.findMany({
      where: { employeeId: emp.id, date: { gte: monthStart(month), lte: monthEnd(month) }, status: { in: payableStatuses as never } },
      orderBy: { date: "asc" },
    });
    const otMinutes = otLogs.reduce((a, l) => a + l.actualMinutes, 0);
    const avgMultiplier =
      otLogs.length > 0 ? otLogs.reduce((a, l) => a + Number(l.multiplier), 0) / otLogs.length : settings.otRules.weekdayMultiplier;

    const rules: PayrollRules = {
      workingDaysPerMonth: 26,
      hoursPerDay: 8,
      countryPreset: company?.country === "IN" ? "IN" : "NONE",
      pfWageCeiling: 15000,
      pfEmployeeRate: 12,
      esiGrossCeiling: 21000,
      esiEmployeeRate: 0.75,
      ptAnnualSlabs: [
        { from: 0, to: 12000, monthly: 0 },
        { from: 12000, to: 15000, monthly: 150 },
        { from: 15000, to: 999999, monthly: 200 },
      ],
      tdsSlabs: [
        { upto: 400000, rate: 0 },
        { upto: 800000, rate: 5 },
        { upto: 1200000, rate: 10 },
        { upto: Number.MAX_SAFE_INTEGER, rate: 15 },
      ],
      standardDeduction: 75000,
    };

    // Late-arrival deduction via the LateArrivalEngine
    const effectiveLate = records.map((r) => Math.max(0, r.lateMinutes - settings.lateRules.graceMinutes));
    const lateMarks = effectiveLate.filter((m) => m > 0).length;
    const dailyRate = gross / rules.workingDaysPerMonth;
    const halfDayTriggered = settings.lateRules.lateMarksBeforeHalfDay > 0 && lateMarks >= settings.lateRules.lateMarksBeforeHalfDay;
    let lateDeduction = 0;
    if (settings.lateRules.deductionType === "PER_MINUTE") lateDeduction = effectiveLate.reduce((a, b) => a + b, 0) * settings.lateRules.perMinuteAmount;
    else if (settings.lateRules.deductionType === "LATE_MARK") lateDeduction = lateMarks * settings.lateRules.lateMarkAmount;
    else if (settings.lateRules.deductionType === "HALF_DAY" || halfDayTriggered) lateDeduction = halfDayTriggered ? dailyRate / 2 : 0;
    lateDeduction = Math.round(lateDeduction);

    const result = computePayroll({
      basic,
      gross,
      components: structureComponents,
      presentDays: present,
      paidLeaveDays: 0,
      lopDays: unpaidLeaveDays,
      otMinutes,
      otMultiplier: avgMultiplier,
      lateDeduction,
      rules,
    });

    payslipData.push({
      payrollRunId: run.id,
      employeeId: emp.id,
      workedDays: result.workedDays,
      paidDays: result.paidDays,
      lopDays: result.lopDays,
      grossEarnings: result.grossEarnings,
      otPay: result.otPay,
      lateDeduction,
      totalDeductions: result.totalDeductions,
      netPay: result.netPay,
      componentsJson: result as unknown as Prisma.InputJsonObject,
    });

    totalGross += result.grossEarnings;
    totalNet += result.netPay;
    totalOt += result.otPay;
  }

  await db.payslip.createMany({ data: payslipData });

  // Link OT logs to payslips and mark them PAID
  const created = await db.payslip.findMany({ where: { payrollRunId: run.id }, select: { id: true, employeeId: true } });
  for (const ps of created) {
    await db.overtimeLog.updateMany({
      where: {
        employeeId: ps.employeeId,
        date: { gte: monthStart(month), lte: monthEnd(month) },
        status: { in: (settings.otRules.requirePreApproval ? ["APPROVED"] : ["AUTO_DRAFT", "APPROVED"]) as never },
      },
      data: { status: "PAID", payslipId: ps.id },
    });
  }

  const finalRun = await db.payrollRun.update({
    where: { id: run.id },
    data: {
      status: "COMPLETED",
      processedById: session.sub,
      processedAt: new Date(),
      totalsJson: {
        employees: payslipData.length,
        totalGross: Math.round(totalGross),
        totalNet: Math.round(totalNet),
        totalOtPay: Math.round(totalOt),
      },
    },
  });

  return Response.json({ run: finalRun, payslips: payslipData.length, totalNet: Math.round(totalNet) });
});
