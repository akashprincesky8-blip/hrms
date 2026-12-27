import {resolveTerms,employerCosts} from "@/lib/compensation";
import { compensation, assertStatutoryEnabled, remainingLate } from "@/lib/payroll-inputs";
import { Prisma, type OvertimeStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { lockKey, periodLockKey, withTxFlag } from "@/lib/db-lock";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { payrollLockBlock } from "@/lib/attendance-lock";
import { aggregateLateMonth, computePayroll, maxDeductionPercent, paidHalfDayFraction, pfWages, roundTo, shiftWindow } from "@/lib/rules";
import { benefitDeductions } from "@/lib/benefits";
import { canteenArrears, canteenDeductions } from "@/lib/canteen";
import { allocateFines, FINE_STATUSES, loadDisciplinePolicy, loadFineCases, loadFineRefunds, loadSuspensions, settledFineRecoveries, subsistenceFor, type SuspensionDay } from "@/lib/discipline-pay";
import { checkMinimumWage, minWageBlocks, minWageWarning, type MinWageResult } from "@/lib/min-wage";
import { attachHoldsToRun, heldPayslipIds, lockMonth } from "@/lib/salary-hold";
import { requirePermission } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";
import { applyDueIncrements } from "@/lib/handlers/increment";
import { loadPayrollCalendar, payrollDay } from "@/lib/payroll/calendar";
import { DEFAULT_ESI_CONTRIBUTION_PERIODS, earlierPeriodMonths, employeeStatutory, esiCoveredEarlier, loadStatutoryBook } from "@/lib/payroll/statutory";
import { capOvertime, otExcessWarning, overtimeRate, quarterStart, type OtLimit } from "@/lib/payroll/overtime";
import { loadRunTax, tdsHook, type EmployeeTax } from "@/lib/payroll/tax";
import { fyOf } from "@/lib/income-tax";
import { todayISO, addCalendarDays, currentMonth, monthEnd, monthStart, weekStart } from "@/lib/utils";
import { dateOnlySchema, monthSchema } from "@/lib/validation";
import { logError } from "@/lib/logger";
import { z } from "zod";

/**
 * `force` (ADMIN only, with `reason`) runs a month although the previous
 * month has no calculated or approved run; the override is audited.
 */
const runSchema = z.object({ month: monthSchema, force: z.boolean().optional(), reason: z.string().trim().max(500).optional() });

/**
 * Lock order for PayrollRun writes: the period key (exclusive) BEFORE the run
 * row. The period-guard triggers of every guarded writer hold the period key
 * shared and then read PayrollRun FOR SHARE, and a PayrollRun write's own
 * trigger claims the period key exclusive after the row is locked; taking
 * the key first makes that claim a re-lock and never waits while holding the
 * row (no deadlock with guarded writers, no S -> X upgrade).
 */
function claimPeriod(tx: Prisma.TransactionClient, companyId: string, month: string) {
  return lockKey(tx, periodLockKey(companyId, month));
}

/** A single PayrollRun write in its own transaction, period key first. */
function writeRun<T>(companyId: string, month: string, write: (tx: Prisma.TransactionClient) => Promise<T>) {
  return db.$transaction(async (tx) => {
    await claimPeriod(tx, companyId, month);
    return write(tx);
  });
}

function previousMonthOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** Roles that may hold payroll permissions; the permission check decides. */
const PAYROLL_ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] as const;

type AttendanceRow = { adjustedMinutes: number; appliedGraceMinutes: number | null; shiftType: { graceMinutes: number; workingDays: number; startTime?: string; endTime?: string; breakMinutes?: number } | null; employeeId: string; date: Date; status: string; lateMinutes: number; workedMinutes: number; otMinutes: number };
type OtRow = { id: string; employeeId: string; date: Date; actualMinutes: number; payableMinutes: number | null; multiplier: unknown; status: string };

const discardSchema = z.object({ reason: z.string().trim().min(10).max(500) });
const MATERIALISED_STATUSES = ["ABSENT", "ON_LEAVE", "HALF_DAY"] as const;
/** Line codes this route writes besides RESERVED_CODES; a salary structure must not use them. */
const RUN_LINE_CODES = ["CANTEEN_ARREARS", "FINE", "FINE_REFUND", "SUBSISTENCE"];

/**
 * Discard a calculated (COMPLETED) run that nobody has approved or paid, so a
 * wrong calculation can be corrected and recalculated. It reverses exactly what
 * the calculation's final transaction wrote: payslips, overtime allocation
 * (payroll is the only writer of OvertimeLog.payableMinutes), advance-due
 * allocations, the attendance rows it materialised, billed canteen entries,
 * applied leave encashments (back to APPROVED) and salary holds it linked.
 * A run with a statutory filing that is not SUPERSEDED cannot be discarded.
 * Approved (LOCKED) or paid runs stay immutable.
 */
async function discardCompleted(session: { companyId: string; sub: string }, run: { id: string; month: string; createdAt: Date; totalsJson: Prisma.JsonValue }, reason: string) {
  const { companyId } = session;
  const start = monthStart(run.month), end = monthEnd(run.month);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  return db.$transaction(async (tx) => {
    // Period first, then the run row (claimPeriod): the run delete's trigger
    // claims the same key, and guarded writes below would otherwise hold it
    // shared first and need an S -> X upgrade.
    await claimPeriod(tx, companyId, run.month);
    // Row lock: a concurrent approval waits here and then finds no run.
    const claimed = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM PayrollRun WHERE id = ${run.id} AND companyId = ${companyId} AND status = 'COMPLETED' AND approvedAt IS NULL AND paidAt IS NULL FOR UPDATE`;
    if (claimed.length !== 1) throw new ApiError(409, "Payroll run changed; reload and try again");
    // The database payroll guard lets only payroll's own writes (session flag) change its outputs.
    return withTxFlag(tx, "payroll_write", async () => {
      const slipIds = (await tx.payslip.findMany({ where: { payrollRunId: run.id }, select: { id: true } })).map((slip) => slip.id);
      if (slipIds.length && await tx.invoiceReconciliation.count({ where: { payslipId: { in: slipIds } } }))
        throw new ApiError(409, "Payslips in this run are reconciled to supplier invoices; reverse those reconciliations first");
      if (slipIds.length && await tx.overtimeLog.count({ where: { companyId, payslipId: { in: slipIds }, status: "PAID" } }))
        throw new ApiError(409, "Overtime in this run is already marked paid");
      if (await tx.statutoryFiling.count({ where: { companyId, payrollRunId: run.id, status: { not: "SUPERSEDED" } } }))
        throw new ApiError(409, "Statutory filings were generated from this run; supersede them before discarding it");
      const canteen = slipIds.length
        ? await tx.canteenConsumption.updateMany({ where: { companyId, payslipId: { in: slipIds } }, data: { payslipId: null } })
        : { count: 0 };
      const encashments = slipIds.length
        ? await tx.leaveEncashment.updateMany({ where: { companyId, payslipId: { in: slipIds }, status: "APPLIED" }, data: { payslipId: null, status: "APPROVED" } })
        : { count: 0 };
      const holds = slipIds.length
        ? await tx.salaryHold.updateMany({ where: { companyId, payslipId: { in: slipIds } }, data: { payslipId: null } })
        : { count: 0 };
      const overtime = slipIds.length
        ? await tx.overtimeLog.updateMany({ where: { companyId, payslipId: { in: slipIds } }, data: { payslipId: null, payableMinutes: null } })
        : { count: 0 };
      const dues = await tx.advanceDue.updateMany({ where: { runId: run.id }, data: { runId: null } });
      // Fine recoveries go with their payslips (cascade); counted for the record.
      const fines = slipIds.length ? await tx.fineRecovery.count({ where: { companyId, payslipId: { in: slipIds } } }) : 0;
      // While a run holds the period, the database guard lets only payroll's own
      // transaction insert attendance, so unpunched rows created since the run
      // was claimed are exactly the ones it materialised.
      const materialised: Prisma.AttendanceRecordWhereInput = {
        companyId, date: { gte: start, lte: lastDay }, createdAt: { gte: run.createdAt },
        status: { in: [...MATERIALISED_STATUSES] }, checkInAt: null, checkOutAt: null, workedMinutes: 0,
      };
      const expectedAbsent = (run.totalsJson as { absencesMaterialized?: unknown } | null)?.absencesMaterialized;
      if (typeof expectedAbsent === "number" && await tx.attendanceRecord.count({ where: { ...materialised, status: "ABSENT" } }) !== expectedAbsent)
        throw new ApiError(409, "Materialised absences no longer match this run; discard refused to protect attendance records");
      // Delete by primary key only (index hint, in chunks): a DELETE that
      // scans the month's rows locks every row it reads (InnoDB has no
      // semi-consistent read for DELETE), so it would wait on a guarded
      // writer's row lock while that writer waits for the period key held
      // here. The rows cannot change in between: attendance writes need that key.
      const materialisedIds = (await tx.attendanceRecord.findMany({ where: materialised, select: { id: true } })).map((row) => row.id);
      let removed = 0;
      for (let i = 0; i < materialisedIds.length; i += 500) {
        const chunk = materialisedIds.slice(i, i + 500);
        removed += await tx.$executeRaw`DELETE /*+ INDEX(AttendanceRecord PRIMARY) */ FROM AttendanceRecord WHERE id IN (${Prisma.join(chunk)})`;
      }
      if (removed !== materialisedIds.length) throw new ApiError(409, "Payroll run changed; reload and try again");
      const attendance = { count: removed };
      await tx.payrollRun.delete({ where: { id: run.id } }); // payslips cascade
      await tx.auditLog.create({ data: { companyId, userId: session.sub, action: "PAYROLL_RUN_DISCARDED", entity: "PayrollRun", entityId: run.id,
        metaJson: { month: run.month, reason, payslips: slipIds.length, overtimeReleased: overtime.count, advanceDuesReleased: dues.count, attendanceRemoved: attendance.count,
          canteenReleased: canteen.count, encashmentsReleased: encashments.count, holdsReleased: holds.count, finesReleased: fines, totals: run.totalsJson ?? null } as Prisma.InputJsonObject } });
      return { payslips: slipIds.length, attendanceRemoved: attendance.count, advanceDuesReleased: dues.count, overtimeReleased: overtime.count,
        canteenReleased: canteen.count, encashmentsReleased: encashments.count, holdsReleased: holds.count, finesReleased: fines };
    });
  }, { timeout: 30_000 });
}

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth([...PAYROLL_ROLES]);
  await requirePermission(session, "payroll.run", "COMPANY");
  await assertCompanyWide(session, "Discarding a payroll run");
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return jsonError("Run id is required");
  const run = await db.payrollRun.findFirst({ where: { id, companyId: session.companyId } });
  if (!run) return jsonError("Payroll run not found", 404);
  if (run.status === "LOCKED" || run.approvedAt || run.paidAt) return jsonError("Approved or paid payroll is immutable", 409);
  if (run.status === "COMPLETED") {
    const body = await req.json().catch(() => null) as { reason?: unknown } | null;
    const parsed = discardSchema.safeParse({ reason: body?.reason ?? url.searchParams.get("reason") ?? undefined });
    if (!parsed.success) return jsonError("Give a reason of at least 10 characters for discarding this calculation");
    const discarded = await discardCompleted(session, run, parsed.data.reason);
    return Response.json({ ok: true, discarded });
  }
  // A PROCESSING run is stale only when its heartbeat (updatedAt, refreshed
  // as processing progresses) has been quiet for 30 minutes.
  const lastActivity = run.updatedAt ?? run.createdAt;
  const staleProcessing = run.status === "PROCESSING" && Date.now() - lastActivity.getTime() > 30 * 60 * 1000;
  if (!(["DRAFT", "FAILED"].includes(run.status) || staleProcessing)) {
    return jsonError("Only draft, failed, or stale processing runs can be deleted", 409);
  }
  const deleted = await writeRun(session.companyId, run.month, async (tx) => {
    const result = await tx.payrollRun.deleteMany({ where: { id, companyId: session.companyId, status: run.status, updatedAt: run.updatedAt } });
    if (result.count === 1) await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PAYROLL_RUN_DELETED", entity: "PayrollRun", entityId: id, metaJson: { month: run.month, status: run.status } } });
    return result;
  });
  if (deleted.count !== 1) return jsonError("Payroll run changed; reload and try again", 409);
  return Response.json({ ok: true });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth([...PAYROLL_ROLES]);
  await requirePermission(session, "payroll.run", "COMPANY");
  await assertCompanyWide(session, "Payroll calculation");
  const parsed = runSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Month must be a valid YYYY-MM value");
  const month = parsed.data.month;
  const initialSettings = await getCompanySettings(session.companyId);
  if (month >= currentMonth(new Date(), initialSettings.timezone)) {
    return jsonError("Payroll can only be run after the month has ended");
  }
  // Companies that require it run payroll only on a LOCKED attendance month.
  const attendanceLock = await payrollLockBlock(db, session.companyId, month);
  if (attendanceLock) return jsonError(attendanceLock, 409);

  const existing = await db.payrollRun.findUnique({ where: { companyId_month: { companyId: session.companyId, month } } });
  if (existing) {
    // A PROCESSING run whose heartbeat went quiet for 30 minutes is assumed
    // crashed (its payslips only commit in the final transaction); clear it
    // so HR can retry instead of being blocked forever.
    const lastActivity = existing.updatedAt ?? existing.createdAt;
    const stale = existing.status === "PROCESSING" && Date.now() - lastActivity.getTime() > 30 * 60 * 1000;
    if (!stale) return jsonError(`Payroll for ${month} already exists (status: ${existing.status})`, 409);
    const deleted = await writeRun(session.companyId, month, (tx) => tx.payrollRun.deleteMany({ where: { id: existing.id, status: "PROCESSING", updatedAt: existing.updatedAt } }));
    if (deleted.count !== 1) return jsonError("Payroll run changed; reload and try again", 409);
  }

  // Months are calculated in order: when the company has an earlier
  // calculated or approved run and the previous calendar month had employees
  // on the rolls, that previous month must be calculated (COMPLETED) or
  // approved (LOCKED) too. The first run is free (failed or abandoned
  // attempts do not count), and so is a month after one nobody was employed
  // in. An administrator may override with a recorded reason (`force` +
  // `reason`, audited).
  const previous = previousMonthOf(month);
  let sequenceOverride: { previous: string; previousStatus: string | null; reason: string } | null = null;
  const earlierRun = await db.payrollRun.findFirst({ where: { companyId: session.companyId, month: { lt: month }, status: { in: ["COMPLETED", "LOCKED"] } }, select: { id: true } });
  const activeInPrevious = earlierRun ? await db.employee.count({ where: {
    companyId: session.companyId, dateOfJoining: { lte: monthEnd(previous) },
    OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: monthStart(previous) } }],
  } }) : 0;
  if (earlierRun && activeInPrevious > 0) {
    const prior = await db.payrollRun.findUnique({ where: { companyId_month: { companyId: session.companyId, month: previous } }, select: { status: true } });
    if (!prior || !["COMPLETED", "LOCKED"].includes(prior.status)) {
      const state = prior ? `is ${prior.status}` : "has not been run";
      if (!parsed.data.force) return jsonError(`Payroll for ${previous} ${state}; calculate the months in order (an administrator may override with a reason)`, 409);
      if (session.role !== "ADMIN") return jsonError("Only an administrator can run payroll out of sequence", 403);
      const reason = parsed.data.reason ?? "";
      if (reason.length < 10) return jsonError("Give a reason of at least 10 characters for running payroll out of sequence");
      sequenceOverride = { previous, previousStatus: prior?.status ?? null, reason };
    }
  }

  // Finish approved increments effective on or before the 1st of the month
  // (structure/designation onto EmployeeSalary) so the snapshot reads them.
  // Later-dated ones stay pending and cannot change this month's salary.
  await db.$transaction((tx) => applyDueIncrements(tx, session.companyId, monthStart(month), { force: true }), { timeout: 30_000 });
  const run = await writeRun(session.companyId, month, (tx) => tx.payrollRun.create({ data: { companyId: session.companyId, month, status: "PROCESSING" } }));
  if (sequenceOverride) await db.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PAYROLL_SEQUENCE_OVERRIDDEN", entity: "PayrollRun", entityId: run.id, metaJson: { month, ...sequenceOverride } } });
  const start = monthStart(month);
  const end = monthEnd(month);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));

  try {
    // Read settings and every input from one database snapshot (REPEATABLE READ). Period
    // guards prevent edits to attendance/leave/OT once PROCESSING is claimed.
    const { settings, employees, existingAttendance, overtime, leaves, dues, gatePasses, calendarData, book, esiContinuing, benefits, canteen, encashments, tax,
      arrears, suspensions, fineCases, fineRefunds, discipline, quarterOt } = await db.$transaction(async (tx) => {
      const settings = await getCompanySettings(session.companyId, tx);
      const company = await tx.company.findUniqueOrThrow({ where: { id: session.companyId }, select: { country: true } });
      if (company.country === "IN") {
        assertStatutoryEnabled(settings.payrollRules);
        if(process.env.NODE_ENV==="production" && await tx.employee.count({where:{companyId:session.companyId,dateOfJoining:{lte:end},OR:[{dateOfLeaving:null},{dateOfLeaving:{gte:start}}],policies:{none:{status:"APPROVED",date:{lte:start},expires:{gte:start}}}}}))throw new ApiError(409,"Approve compensation schedules for all employees before calculating Indian payroll");
      }
      const pending = { employee: { companyId: session.companyId }, status: "PENDING" as const, date: { gte: start, lte: end } };
      if (await tx.regularizationRequest.count({where: pending}) || await tx.lateAdjustment.count({ where: { attendance: {companyId: session.companyId}, date: pending.date, status: "PENDING" } })) {
        throw new ApiError(409, "Resolve pending attendance and late requests before payroll");
      }
      const pendingLeave = await tx.leaveRequest.count({ where: { employee: pending.employee, startDate: {lte:end}, endDate: {gte:start}, status: "PENDING" } });
      const pendingOt = await tx.overtimeLog.count({ where: { companyId:session.companyId, date:pending.date,
        status: {in:settings.otRules.requirePreApproval ? ["PENDING","AUTO_DRAFT"] : ["PENDING"]} } });
      if (pendingLeave || pendingOt) throw new ApiError(409, `Resolve ${pendingLeave} leave and ${pendingOt} overtime requests before payroll`);
      // Every unrecovered, unallocated due up to this month, oldest first, so a
      // due missed by an earlier run is still recovered (once: runId/settlementId).
      const dues = await tx.advanceDue.findMany({where:{date:{lte:end},runId:null,settlementId:null,advance:{employee:{companyId:session.companyId},paidAt:{not:null}}},orderBy:[{date:"asc"},{id:"asc"}]});
      const gatePasses = await tx.gatePass.findMany({where:{attendance:{companyId:session.companyId},date:pending.date,status:{in:["PENDING","APPROVED"]}}});
      if(gatePasses.some(p=>!p.returnAt))throw new ApiError(409,"Resolve outstanding gate passes first");
      const payableStatuses: OvertimeStatus[] = settings.otRules.requirePreApproval ? ["APPROVED"] : ["AUTO_DRAFT", "APPROVED"];
      const [employees, existingAttendance, overtime, leaves] = await Promise.all([
      tx.employee.findMany({
        where: {
          companyId: session.companyId,
          dateOfJoining: { lte: end },
          OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: start } }],
        },
        include: { salary: { include: { structure: true } }, defaultShift: true, location: { select: { name: true, state: true, minWageIndustry: true, minWageZone: true } },
          policies:{where:{status:"APPROVED",date:{lte:start}},orderBy:{date:"desc"},take:1},
          siteAssignments:{where:{date:{gte:start,lte:end}},include:{shift:true}},
          contractorMonths: { where: { date:start, isActive:true }, select: {contractorId:true} },
          salaryRevisions: { where: { effectiveFrom: { lte: end } }, orderBy: { effectiveFrom: "desc" }, take: 1 },
          shiftAssignments: { where: { startDate: {lte: end}, OR: [{ endDate: null }, {endDate: {gte: start}}] }, include: { shiftType: true }, orderBy: {startDate: "desc"} },
        },
        orderBy: { employeeCode: "asc" },
      }),
      tx.attendanceRecord.findMany({
        where: { companyId: session.companyId, date: { gte: start, lte: end } },
        select: { employeeId: true, date: true, status: true, checkInAt: true, checkOutAt: true, adjustedMinutes: true, appliedGraceMinutes: true, shiftType: { select: { graceMinutes: true, workingDays: true, startTime: true, endTime: true, breakMinutes: true } }, lateMinutes: true, workedMinutes: true, otMinutes: true },
      }),
      tx.overtimeLog.findMany({
        where: { companyId: session.companyId, OR: [
          {date: { gte: start, lte: end }, status: { in: payableStatuses }},
          {date: { gte: weekStart(start), lt: start }, status: { in: ["AUTO_DRAFT", "APPROVED", "PAID"] }},
        ] },
        orderBy: [{ employeeId: "asc" }, { date: "asc" }],
        select: { id: true, employeeId: true, date: true, actualMinutes: true, payableMinutes: true, multiplier: true, status: true },
      }),
      tx.leaveRequest.findMany({
        where: {
          employee: { companyId: session.companyId }, status: "APPROVED",
          startDate: { lte: end }, endDate: { gte: start },
        },
        include: { leaveType: { select: { name: true, isPaid: true } } },
      }),
      ]);
      const employeeIds = employees.map((employee) => employee.id);
      const india = settings.payrollRules.countryPreset === "IN";
      // Stage 3 inputs from the same snapshot: rotation/plant calendar,
      // published statutory rules (in force on the month's last day), benefit
      // premiums, canteen, approved in-service leave encashments and TDS.
      // Published OT rules come with the statutory book.
      const [calendarData, book, benefits, canteen, encashments, tax, quarterOt] = await Promise.all([
        loadPayrollCalendar(tx, session.companyId, employeeIds, start, lastDay),
        india ? loadStatutoryBook(tx, session.companyId, lastDay) : Promise.resolve(null),
        benefitDeductions(tx, session.companyId, start, lastDay),
        canteenDeductions(tx, session.companyId, start, lastDay),
        // Not those linked to a full and final settlement: it pays them.
        tx.leaveEncashment.findMany({
          where: { companyId: session.companyId, context: "IN_SERVICE", status: "APPROVED", payslipId: null, exitCaseId: null },
          select: { id: true, employeeId: true, amount: true, basisJson: true, updatedAt: true }, orderBy: { createdAt: "asc" },
        }),
        india && employeeIds.length ? loadRunTax(tx, session.companyId, month, employeeIds) : Promise.resolve(new Map<string, EmployeeTax>()),
        // Overtime paid by calculated or approved runs earlier in this
        // calendar quarter (for a published OT rule's quarterly limit).
        india && quarterStart(start) < start && employeeIds.length
          ? tx.overtimeLog.groupBy({ by: ["employeeId"], _sum: { payableMinutes: true }, where: {
            companyId: session.companyId, employeeId: { in: employeeIds }, date: { gte: quarterStart(start), lt: start }, payableMinutes: { gt: 0 },
            payslip: { payrollRun: { status: { in: ["COMPLETED", "LOCKED"] } } },
          } })
          : Promise.resolve([]),
      ]);
      // ESI continuation: covered earlier in the contribution period. The
      // published rule's periods, else the default ESI periods (settings or
      // compensation-schedule rates).
      const esiRule = book?.rule("ESI", null);
      const esiContinuing = india
        ? await esiCoveredEarlier(tx, session.companyId, earlierPeriodMonths(esiRule?.payload.contributionPeriods ?? DEFAULT_ESI_CONTRIBUTION_PERIODS, month))
        : new Set<string>();
      // Stage 6: canteen arrears of settled earlier months, disciplinary
      // suspensions and fines, and the company's discipline policy.
      const [arrears, suspensions, fineCases, fineRefunds, discipline] = await Promise.all([
        canteenArrears(tx, session.companyId, start),
        loadSuspensions(tx, session.companyId, employeeIds, start, lastDay),
        loadFineCases(tx, session.companyId, employeeIds, { lastDay, timezone: settings.timezone, excludeRunId: run.id }),
        loadFineRefunds(tx, session.companyId, { excludeRunId: run.id }),
        loadDisciplinePolicy(tx, session.companyId),
      ]);
      return { settings, employees, existingAttendance, overtime, leaves, dues, gatePasses, calendarData, book, esiContinuing, benefits, canteen, encashments, tax,
        arrears, suspensions, fineCases, fineRefunds, discipline, quarterOt };
    }, { isolationLevel: "RepeatableRead", timeout: 30_000 });

    // Never apply a salary to dates before its declared effective date. The
    // current model cannot prorate a mid-month structure change or reconstruct an old
    // salary, so fail closed instead of silently generating wrong payslips.
    const missingHistory = employees.filter((employee) => {
      if (!employee.salary) return false;
      const joined = new Date(Date.UTC(employee.dateOfJoining.getUTCFullYear(), employee.dateOfJoining.getUTCMonth(), employee.dateOfJoining.getUTCDate()));
      const periodStart = joined > start ? joined : start;
      return employee.salary.effectiveFrom > periodStart;
    });
    if (missingHistory.length) throw new ApiError(409, `Payroll needs verified salary history for ${missingHistory.length} employee(s); current salaries became effective after the payroll period started.`);

    // Older dues of someone outside this run are left for their F&F settlement;
    // only a due falling in this month blocks, as before.
    const inRun = new Set(employees.map((e) => e.id));
    if(dues.some(d=>d.date>=start&&!inRun.has(d.employeeId)))throw new ApiError(409,"Review outstanding advances for employees outside payroll");
    const allocatedDues: typeof dues = [];
    let deferredDues = 0;
    // Per-employee inputs grouped once (not filtered per employee).
    const groupBy = <T extends { employeeId: string }>(rows: T[]) => {
      const out = new Map<string, T[]>();
      for (const row of rows) { const list = out.get(row.employeeId); if (list) list.push(row); else out.set(row.employeeId, [row]); }
      return out;
    };
    const duesByEmployee = groupBy(dues);
    const passesByEmployee = groupBy(gatePasses);
    const refundsByEmployee = groupBy(fineRefunds);
    const deductionLimit = maxDeductionPercent(settings.payrollRules);
    const incomplete = existingAttendance.filter(r => !!r.checkInAt !== !!r.checkOutAt ||
      (["PRESENT", "LATE"].includes(r.status) && r.workedMinutes <= 0));
    if (incomplete.length) throw new ApiError(409, `Resolve ${incomplete.length} missing or incomplete punch(es) before payroll`);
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
    // Holidays per employee: company holidays plus their own plant's (paid or not).
    const holidaysOf = new Map<string, Set<string>>();
    const generatedAttendance: { companyId: string; employeeId: string; date: Date; status: "ABSENT" | "ON_LEAVE" | "HALF_DAY"; notes?: string }[] = [];
    const calendar = new Map<string, Set<string>>();
    const fullMonthWorkingDays = new Map<string, number>();
    const suspendedOn = (employeeId: string) => new Map((suspensions.get(employeeId) ?? []).map((day) => [day.date, day]));

    // Materialize every missing working day. This makes dashboard/report absence counts real,
    // while payroll still derives LOP independently from the complete period.
    for (const employee of employees) {
      const rows = attendanceByEmployee.get(employee.id) ?? [];
      const existingDates = new Set(rows.map((row) => row.date.toISOString().slice(0, 10)));
      const employeeLeaves = leaveByEmployee.get(employee.id) ?? [];
      const workDates = new Set<string>();
      calendar.set(employee.id, workDates);
      const recordedShift = new Map(rows.map(row => [row.date.getTime(), row.shiftType]));
      const holidayDates = new Set<string>();
      holidaysOf.set(employee.id, holidayDates);
      let fullMonthExpected = 0;
      const suspended = suspendedOn(employee.id);
      const joined = new Date(Date.UTC(employee.dateOfJoining.getUTCFullYear(), employee.dateOfJoining.getUTCMonth(), employee.dateOfJoining.getUTCDate()));
      for (let day = start; day <= lastDay; day = addCalendarDays(day, 1)) {
        const key = day.toISOString().slice(0, 10);
        // Rotation week-offs and plant holidays come from the same day
        // resolution as attendance; without them this is the company weekly
        // off and paid company holidays, as before.
        const plan = payrollDay(calendarData, employee, day, settings.weekOffDay, recordedShift.get(day.getTime()));
        if (plan.holiday) holidayDates.add(key);
        if (!plan.working) continue;
        fullMonthExpected++;
        if (day < joined || (employee.dateOfLeaving && day > employee.dateOfLeaving)) continue;
        workDates.add(key);
        if (existingDates.has(key)) continue;
        const leave = employeeLeaves.find((item) => item.startDate <= day && item.endDate >= day);
        const status = leave ? (leave.isHalfDay ? "HALF_DAY" : "ON_LEAVE") : "ABSENT";
        // Attendance keeps its own statuses; a suspension day is still ABSENT
        // there (noted), and payroll treats it as suspension, not absence.
        const suspendedDay = suspended.get(key);
        const synthetic: AttendanceRow = { employeeId: employee.id, date: day, status, appliedGraceMinutes: null, adjustedMinutes: 0, shiftType: null, lateMinutes: 0, workedMinutes: 0, otMinutes: 0 };
        rows.push(synthetic);
        generatedAttendance.push({
          companyId: session.companyId, employeeId: employee.id, date: day, status,
          ...(leave ? { notes: `Approved ${leave.leaveType.name}: ${leave.reason}` } : suspendedDay ? { notes: `Suspended: disciplinary case ${suspendedDay.caseNo}` } : {}),
        });
      }

      fullMonthWorkingDays.set(employee.id, fullMonthExpected);
      attendanceByEmployee.set(employee.id, rows);
    }

    let totalGross = 0;
    let totalNet = 0;
    let totalOt = 0;
    const paidOtByEmployee = new Map<string, { id: string; minutes: number }[]>();
    const payslipData: Prisma.PayslipCreateManyInput[] = [];
    // Rows the final transaction links to their payslips (employeeId → ids).
    const canteenLinks = new Map<string, string[]>();
    const encashmentLinks = new Map<string, string[]>();
    const warnings: string[] = [];
    const monthNumber = Number(month.slice(5, 7));
    const quarterOtUsed = new Map(quarterOt.map((row) => [row.employeeId, row._sum.payableMinutes ?? 0]));
    const statutoryOn = lastDay.toISOString().slice(0, 10);

    // Approved in-service encashments due by this month (basisJson.payMonth,
    // else approved by month end). Leave balances were debited at approval.
    const encashByEmployee = new Map<string, { id: string; amount: number }[]>();
    for (const row of encashments) {
      const payMonth = (row.basisJson as { payMonth?: unknown } | null)?.payMonth;
      if (typeof payMonth === "string" ? payMonth > month : row.updatedAt > end) continue;
      if (!inRun.has(row.employeeId)) continue;
      const list = encashByEmployee.get(row.employeeId) ?? [];
      list.push({ id: row.id, amount: Number(row.amount) });
      encashByEmployee.set(row.employeeId, list);
    }
    const outside = (ids: Iterable<string>) => [...ids].filter((id) => !inRun.has(id)).length;
    if (outside(canteen.keys())) warnings.push(`${outside(canteen.keys())} employee(s) outside this payroll have unbilled canteen entries for ${month}; recover them in their settlement.`);
    if (outside(arrears.keys())) warnings.push(`${outside(arrears.keys())} employee(s) outside this payroll have unbilled canteen arrears from earlier months; recover them in their settlement.`);
    if (discipline.source === "default (stored policy invalid)") warnings.push("The stored discipline policy is invalid; payroll used the default fine cap and subsistence rates. Save the policy again in settings.");
    const policy6 = discipline.policy;
    const blockOnMinWage = minWageBlocks(settings.payrollRules);
    const belowMinimum: string[] = [];
    // Run-level warnings collected per employee (shown at the top of the run).
    const noStatePt: { code: string; plant: string }[] = [];
    const taxNotComputed: { code: string; regime: string }[] = [];
    // Fine instalments the final transaction records (employeeId → rows).
    const fineLinks = new Map<string, { caseId: string; caseNo: string; amount: number }[]>();
    // Refunds of fines lowered on appeal; someone without a slip in this run
    // (exited) is refunded in their settlement instead.
    for (const refund of fineRefunds.filter((row) => !inRun.has(row.employeeId)))
      warnings.push(`${refund.employeeCode}: fine refund of ${refund.amount.toFixed(2)} for case ${refund.caseNo} (appeal) is due but the employee has no payslip in this run; pay it in their settlement.`);
    if (outside(benefits.keys())) warnings.push(`${outside(benefits.keys())} employee(s) outside this payroll have benefit premiums for ${month} that were not deducted.`);

    for (const employee of employees) {
      const revision = employee.salaryRevisions[0];
      const basic = Number(revision?.basicAmount ?? employee.salary?.basicAmount ?? employee.baseSalary);
      const { gross, components } = compensation(basic, employee.salary ? employee.salary.structure.componentsJson : []);
      const ownCode = components.find((c) => RUN_LINE_CODES.includes(c.code.trim().toUpperCase()));
      if (ownCode) throw new ApiError(409, `Salary structure of ${employee.employeeCode} uses reserved payroll code ${ownCode.code}`);
      const structureComponents = components.map((c) => ({ ...c }));
      const version=employee.policies[0];
      if(version && version.expires<start)throw new ApiError(409,`Renew the expired compliance policy for ${employee.employeeCode}`);
      const policy=version?resolveTerms(version.terms,settings.payrollRules,basic):null;
      const records = attendanceByEmployee.get(employee.id) ?? [];
      const workDates = calendar.get(employee.id)!;
      const holidayDates = holidaysOf.get(employee.id) ?? new Set<string>();
      // Decided suspension on this employee's working days (holidays keep
      // their own treatment). Attendance cannot show work on such a day.
      const suspendedDays: SuspensionDay[] = (suspensions.get(employee.id) ?? []).filter((day) => workDates.has(day.date) && !holidayDates.has(day.date));
      const suspendedKeys = new Set(suspendedDays.map((day) => day.date));
      for (const row of records) {
        const key = row.date.toISOString().slice(0, 10);
        if (suspendedKeys.has(key) && (row.workedMinutes > 0 || ["PRESENT", "LATE"].includes(row.status)))
          throw new ApiError(409, `Attendance shows ${employee.employeeCode} working on ${key}, a day of suspension (case ${suspendedDays.find((d) => d.date === key)!.caseNo}); correct the attendance or the suspension dates before payroll`);
      }
      const payableRecords = records.filter((row) => {
        const key = row.date.toISOString().slice(0, 10);
        return workDates.has(key);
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
      // A day demoted to ABSENT (minutes below the half-day minimum) was not worked: its leave is paid.
      const workedDateSet = new Set(
        records.filter((row) => row.workedMinutes > 0 && row.status !== "ABSENT").map((row) => row.date.toISOString().slice(0, 10)),
      );
      let paidLeaveDays = 0;
      for (const leave of (leaveByEmployee.get(employee.id) ?? []).filter((item) => item.leaveType.isPaid)) {
        if (leave.isHalfDay) {
          const key = leave.startDate.toISOString().slice(0, 10);
          const row = records.find((item) => item.date.toISOString().slice(0, 10) === key);
          // A worked half day and half-day paid leave complement each other.
          if (workDates.has(key) && !holidayDates.has(key) && !suspendedKeys.has(key)) paidLeaveDays += paidHalfDayFraction(row?.status, row?.workedMinutes);
          continue;
        }
        const leaveStart = leave.startDate > start ? leave.startDate : start;
        const leaveEnd = leave.endDate < lastDay ? leave.endDate : lastDay;
        for (let day = leaveStart; day <= leaveEnd; day = addCalendarDays(day, 1)) {
          const key = day.toISOString().slice(0, 10);
          if (workDates.has(key) && !holidayDates.has(key) && !workedDateSet.has(key) && !suspendedKeys.has(key)) paidLeaveDays++;
        }
      }
      const fullExpected = fullMonthWorkingDays.get(employee.id) ?? settings.payrollRules.workingDaysPerMonth;
      // Suspension days are never absence penalties. By policy they are either
      // loss of pay with a subsistence allowance (default) or paid in full.
      const suspensionPaid = policy6.suspensionCountsAsLop ? 0 : suspendedDays.length;
      paidLeaveDays += suspensionPaid;
      const unpaidActualDays = Math.max(0, fullExpected - presentDays - paidLeaveDays);
      // Unpaid working days while employed (no days before joining or after
      // leaving): PF ECR NCP days and ESI days are read from this
      // (statutory-files.ts paidCalendarDays), not re-derived from lopDays.
      const unpaidEmployedDays = Math.max(0, Math.round((workDates.size - presentDays - paidLeaveDays) * 100) / 100);
      // Normalize calendar working days to the company's payroll denominator;
      // this also prorates joiners and leavers without hardcoding 26 days.
      const lopDays = fullExpected > 0
        ? Math.round((unpaidActualDays * settings.payrollRules.workingDaysPerMonth / fullExpected) * 100) / 100
        : 0;
      // Loss of pay is costed from the unpaid share directly; lopDays (rounded
      // to 2 places) is what the payslip shows.
      const lopFraction = fullExpected > 0 ? Math.min(1, unpaidActualDays / fullExpected) : 0;

      const effectiveLate = payableRecords.map((row) => remainingLate(row, settings.lateRules.graceMinutes));
      const late = aggregateLateMonth(effectiveLate, settings.lateRules, gross / settings.payrollRules.workingDaysPerMonth);

      const state = employee.location?.state?.trim().toUpperCase() || null;
      // Published OT rule of the plant state (state first, then central): its
      // rate is a minimum (max of company multiplier and rule rate) and its
      // hour limits apply where stricter than the company caps
      // (src/lib/payroll/overtime.ts). Without one, company settings as before.
      const otTerms = book?.overtime(state) ?? null;
      const otRule = otTerms ? { rateMultiplier: otTerms.rateMultiplier, source: otTerms.source } : null;
      const otRate = (multiplier: number) => overtimeRate(multiplier, otTerms);
      const logs = otByEmployee.get(employee.id) ?? [];
      let monthUsed = 0;
      let quarterUsed = quarterOtUsed.get(employee.id) ?? 0;
      const dayUsed = new Map<string, number>();
      const otExcess: Partial<Record<OtLimit, number>> = {};
      const weekUsed = new Map<string, number>();
      const buckets: { minutes: number; multiplier: number }[] = [];
      const paidLogs: { id: string; minutes: number }[] = [];
      // Overtime is paid only for time actually worked beyond the schedule on
      // that day (all worked time on a week-off or holiday), whatever minutes
      // an approver entered: approval cannot create unworked overtime.
      const workedOt = new Map<string, number>();
      for (const row of records) {
        const key = row.date.toISOString().slice(0, 10);
        const offDay = !workDates.has(key) || holidayDates.has(key);
        const scheduled = row.shiftType?.startTime && row.shiftType.endTime
          ? shiftWindow(row.shiftType.startTime, row.shiftType.endTime, row.shiftType.breakMinutes ?? 0).scheduledMinutes
          : settings.payrollRules.hoursPerDay * 60;
        // Rounded like approval (settings.otRules.roundingMinutes, nearest
        // step; src/app/api/overtime/[id]/route.ts), so minutes an approver
        // could approve from these punches are payable in full.
        workedOt.set(key, roundTo(Math.max(0, offDay ? row.workedMinutes : row.workedMinutes - scheduled), settings.otRules.roundingMinutes));
      }
      for (const log of logs) {
        const weekKey = weekStart(log.date).toISOString().slice(0, 10);
        const usedWeek = weekUsed.get(weekKey) ?? 0;
        // Carry the opening week across the month boundary, never pay it twice.
        if (log.date < start) {
          if (log.status !== "AUTO_DRAFT" || !settings.otRules.requirePreApproval) {
            weekUsed.set(weekKey, usedWeek + (log.payableMinutes ?? log.actualMinutes));
          }
          continue;
        }
        const dayKey = log.date.toISOString().slice(0, 10);
        const capped = capOvertime(
          Math.min(log.actualMinutes, workedOt.get(dayKey) ?? 0),
          { day: dayUsed.get(dayKey) ?? 0, week: usedWeek, month: monthUsed, quarter: quarterUsed },
          settings.otRules, otTerms,
        );
        // Over a published limit: not paid as overtime, reported to HR below.
        if (capped.limit && capped.excess > 0) otExcess[capped.limit] = (otExcess[capped.limit] ?? 0) + capped.excess;
        const minutes = capped.minutes;
        if (!minutes) continue;
        workedOt.set(dayKey, (workedOt.get(dayKey) ?? 0) - minutes);
        monthUsed += minutes;
        quarterUsed += minutes;
        dayUsed.set(dayKey, (dayUsed.get(dayKey) ?? 0) + minutes);
        weekUsed.set(weekKey, usedWeek + minutes);
        buckets.push({ minutes, multiplier: otRate(Number(log.multiplier)) });
        paidLogs.push({ id: log.id, minutes });
      }
      paidOtByEmployee.set(employee.id, paidLogs);

      const recordOn = new Map(payableRecords.map((r) => [r.date.getTime(), r]));
      const unpaidMinutes = (passesByEmployee.get(employee.id) ?? []).filter(p=>!p.paid&&workDates.has(p.date.toISOString().slice(0,10))).reduce((s,p)=>{
        const row=recordOn.get(p.date.getTime());
        if(!row || !["PRESENT","LATE"].includes(row.status)) throw new ApiError(409,`Reconcile overlapping absence and unpaid pass for ${employee.employeeCode}`);
        return s+p.minutes;
      },0);
      const passCharge = Number((unpaidMinutes*gross/settings.payrollRules.workingDaysPerMonth/settings.payrollRules.hoursPerDay/60).toFixed(2));
      const gateLine = passCharge ? [{code:"GATE",name:"Unpaid gate pass",value:passCharge,type:"DEDUCTION" as const,calcType:"FIXED" as const}] : [];
      const slipWarnings: string[] = [];
      const otExcessNote = otTerms ? otExcessWarning(otTerms, otExcess) : null;
      if (otExcessNote) slipWarnings.push(otExcessNote);
      // Statutory terms: a published rule (central PF/ESI; PT/LWF/minimum wage
      // of the plant's state) wins over the compensation schedule and the
      // company settings; the source of each is recorded on the payslip.
      const stat = book ? employeeStatutory(book, {
        state, gender: employee.gender, month: monthNumber, baseSource: version ? `policy:${version.id}` : "company settings", esiContinuing: esiContinuing.has(employee.id),
        employee: { pfApplicable: employee.pfApplicable, epsEligible: employee.epsEligible, higherPensionOpted: employee.higherPensionOpted, ptExempt: employee.ptExempt, dateOfBirth: employee.dateOfBirth },
        monthStart: start, monthEnd: lastDay,
      }) : null;
      if (stat) slipWarnings.push(...stat.warnings);
      // Labour welfare fund only under a published LWF rule of the plant's state.
      if (policy?.lwfWarning && !stat?.employer.lwfRule) slipWarnings.push(policy.lwfWarning);
      // Minimum wage (India, published rules only): basic + DA of the salary
      // structure for the paid days against the notified rate; see min-wage.ts.
      const minWage: MinWageResult | null = stat ? checkMinimumWage({
        rule: stat.minWageRule, state, industry: employee.location?.minWageIndustry, zone: employee.location?.minWageZone,
        skillCategory: employee.skillCategory, basic, components: structureComponents,
        workingDaysPerMonth: settings.payrollRules.workingDaysPerMonth, lopDays,
      }) : null;
      const minWageNote = minWage ? minWageWarning(minWage) : null;
      if (minWageNote) slipWarnings.push(minWageNote);
      if (minWage?.checked && minWage.belowMinimum) belowMinimum.push(`${employee.employeeCode} (shortfall ${minWage.shortfall.toFixed(2)})`);
      // Subsistence allowance for suspended days withheld as loss of pay: the
      // policy percent of exactly the wage LOP deducts for each such day.
      const payDays = (policy?.rules ?? settings.payrollRules).workingDaysPerMonth;
      const dayValue = fullExpected > 0 ? (gross / payDays) * (settings.payrollRules.workingDaysPerMonth / fullExpected) : 0;
      const subsistence = policy6.suspensionCountsAsLop ? subsistenceFor(suspendedDays, dayValue, policy6) : [];
      for (const line of subsistence) {
        if (line.amount > 0) components.push({ code: "SUBSISTENCE", name: `Subsistence allowance: case ${line.caseNo} (${line.days} day${line.days === 1 ? "" : "s"})`, value: line.amount, type: "EARNING", calcType: "FIXED" });
      }
      const employeeTax = tax.get(employee.id);
      if (employeeTax?.warning) slipWarnings.push(employeeTax.warning);
      if (employeeTax && !employeeTax.engine) taxNotComputed.push({ code: employee.employeeCode, regime: employeeTax.regime });
      const encashed = encashByEmployee.get(employee.id) ?? [];
      const encashTotal = Math.round(encashed.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
      const nonWageEarnings = encashTotal > 0 ? [{ code: "LEAVE_ENC", name: "Leave encashment", amount: encashTotal }] : [];
      // computePayroll's taxable salary already leaves out NON_TAXABLE_LINES
      // (loss of pay, late-arrival and gate-pass deductions); fine refunds are
      // added after the calculation and never reach it.
      const tds = tax.size ? tdsHook(employeeTax, month, gross) : undefined;
      const calculate = (lines: typeof components) => computePayroll({
        basic, gross, components: lines, presentDays, paidLeaveDays, lopDays, lopFraction,
        otMinutes: monthUsed, otMultiplier: otRate(settings.otRules.weekdayMultiplier), otBuckets: buckets,
        lateDeduction: late.deductionAmount, rules: policy?.rules??settings.payrollRules,
        ...(stat ? { statutory: stat.input } : {}), ...(nonWageEarnings.length ? { nonWageEarnings } : {}), ...(tds ? { tds } : {}),
      });
      // Optional deductions are taken whole, in order, while they fit in this
      // month's pay and within the company's deduction limit
      // (payrollRules.maxDeductionPercent, default 50% of the month's wages
      // after LOP; statutory, late and gate-pass deductions count towards it
      // but are never deferred): benefit premiums, canteen, canteen arrears,
      // fines, then advance dues oldest first. A due that does not fit waits
      // for the next run or the F&F settlement; a premium or canteen bill that
      // does not fit is not deducted, is recorded as a warning, and its
      // canteen entries stay unbilled.
      const employeeDues = duesByEmployee.get(employee.id) ?? [];
      const benefitLines = benefits.get(employee.id) ?? [];
      const canteenEntry = canteen.get(employee.id);
      const canteenOld = arrears.get(employee.id);
      const employeeFines = fineCases.get(employee.id) ?? [];
      const optional = employeeDues.length || benefitLines.some((line) => line.amount > 0) || (canteenEntry?.amount ?? 0) > 0 || (canteenOld?.amount ?? 0) > 0 || employeeFines.length;
      const trial = optional ? calculate([...components, ...gateLine]) : null;
      // netRoom: pay left (net >= 0); headroom: also within the deduction limit.
      let netRoom = trial ? Math.round((trial.grossEarnings - trial.totalDeductions) * 100) : 0;
      let headroom = netRoom;
      if (trial) {
        const trialLop = trial.lines.find((l) => l.code === "LOP")?.amount ?? 0;
        const limitPaise = Math.floor(Math.round((trial.grossEarnings - trialLop) * 100) * deductionLimit / 100);
        headroom = Math.max(0, Math.min(netRoom, limitPaise - Math.round((trial.totalDeductions - trialLop) * 100)));
      }
      const take = (paise: number) => { headroom -= paise; netRoom -= paise; };
      const noRoom = (paise: number) => paise <= netRoom
        ? `it would take this month's deductions above the ${deductionLimit}% limit of wages`
        : "it does not fit in this month's pay";
      const employerBenefits: { code: string; name: string; enrolmentId: string; employee: number; employer: number; deducted: boolean }[] = [];
      for (const line of benefitLines) {
        const paise = Math.round(line.amount * 100);
        const fits = paise > 0 && paise <= headroom;
        if (fits) {
          take(paise);
          components.push({ code: line.code, name: line.name, value: paise / 100, type: "DEDUCTION", calcType: "FIXED" });
        } else if (paise > 0) slipWarnings.push(`${line.name} premium of ${line.amount} not deducted: ${noRoom(paise)}`);
        employerBenefits.push({ code: line.code, name: line.name, enrolmentId: line.enrolmentId, employee: fits ? line.amount : 0, employer: line.employerAmount, deducted: fits });
      }
      if (canteenEntry && canteenEntry.amount > 0) {
        const paise = Math.round(canteenEntry.amount * 100);
        if (paise <= headroom) {
          take(paise);
          components.push({ code: "CANTEEN", name: "Canteen", value: paise / 100, type: "DEDUCTION", calcType: "FIXED" });
          canteenLinks.set(employee.id, canteenEntry.entryIds);
        } else slipWarnings.push(`Canteen of ${canteenEntry.amount} not deducted: ${noRoom(paise)}; the entries stay unbilled`);
      }
      // Unbilled canteen rows of earlier, settled months (canteenArrears).
      if (canteenOld && canteenOld.amount > 0) {
        const paise = Math.round(canteenOld.amount * 100);
        const months = canteenOld.months.join(", ");
        if (paise <= headroom) {
          take(paise);
          components.push({ code: "CANTEEN_ARREARS", name: `Canteen arrears (${months})`, value: paise / 100, type: "DEDUCTION", calcType: "FIXED" });
          canteenLinks.set(employee.id, [...(canteenLinks.get(employee.id) ?? []), ...canteenOld.entryIds]);
        } else slipWarnings.push(`Canteen arrears of ${canteenOld.amount} (${months}) not deducted: ${paise <= netRoom ? `they would take this month's deductions above the ${deductionLimit}% limit of wages` : "they do not fit in this month's pay"}; the entries stay unbilled`);
      }
      // Disciplinary fines: instalments up to the policy cap of this wage
      // period's wages (after LOP, without leave encashment) and what pay is left.
      const fineRecoveries: { caseId: string; caseNo: string; amount: number; outstandingAfter: number }[] = [];
      if (employeeFines.length && trial) {
        const trialWages = Math.max(0, trial.grossEarnings - encashTotal - (trial.lines.find((l) => l.code === "LOP")?.amount ?? 0));
        const allocation = allocateFines(employeeFines, { month, wages: trialWages, headroomPaise: headroom, policy: policy6 });
        slipWarnings.push(...allocation.warnings);
        for (const fine of allocation.recoveries) {
          const paise = Math.round(fine.amount * 100);
          take(paise);
          components.push({ code: "FINE", name: `Fine recovery: case ${fine.caseNo}`, value: fine.amount, type: "DEDUCTION", calcType: "FIXED" });
          fineRecoveries.push(fine);
        }
        if (fineRecoveries.length) fineLinks.set(employee.id, fineRecoveries.map(({ caseId, caseNo, amount }) => ({ caseId, caseNo, amount })));
      }
      if (encashed.length) encashmentLinks.set(employee.id, encashed.map((row) => row.id));
      let recoveryPaise = 0;
      const recovered: typeof dues = [];
      let deferReason = "";
      for (const due of employeeDues) {
        const paise = Math.round(Number(due.amount) * 100);
        if (paise > headroom) { deferReason = noRoom(paise); break; }
        take(paise); recoveryPaise += paise; recovered.push(due);
      }
      allocatedDues.push(...recovered);
      deferredDues += employeeDues.length - recovered.length;
      if (recovered.length < employeeDues.length) {
        const left = employeeDues.slice(recovered.length).reduce((sum, due) => sum + Math.round(Number(due.amount) * 100), 0) / 100;
        slipWarnings.push(`Salary advance recovery of ${left.toFixed(2)} (${employeeDues.length - recovered.length} instalment(s)) deferred to a later month: ${deferReason}`);
      }
      if(recoveryPaise)components.push({code:"ADVANCE",name:"Salary advance recovery",value:recoveryPaise/100,type:"DEDUCTION",calcType:"FIXED"});
      components.push(...gateLine);
      const result = calculate(components);
      if(result.totalDeductions>result.grossEarnings)throw new ApiError(409,`Review deductions exceeding earnings for ${employee.employeeCode}`);
      // Fine refunds (appeal lowered the fine) are paid back on top, after the
      // calculation: not wages for PF/ESI/PT/LWF, not taxable income (the fine
      // never reduced taxable pay), and not limited by the fine cap.
      let refundTotal = 0;
      for (const refund of refundsByEmployee.get(employee.id) ?? []) {
        result.lines.push({ code: "FINE_REFUND", name: `Fine refund: case ${refund.caseNo} (appeal)`, type: "EARNING", amount: refund.amount });
        refundTotal = Math.round((refundTotal + refund.amount) * 100) / 100;
        // Stored as a negative recovery (amount < 0), on the slip and in FineRecovery.
        fineRecoveries.push({ caseId: refund.caseId, caseNo: refund.caseNo, amount: -refund.amount, outstandingAfter: 0 });
      }
      if (refundTotal) {
        result.grossEarnings = Math.round((result.grossEarnings + refundTotal) * 100) / 100;
        result.netPay = Math.round((result.netPay + refundTotal) * 100) / 100;
        fineLinks.set(employee.id, fineRecoveries.map(({ caseId, caseNo, amount }) => ({ caseId, caseNo, amount })));
      }
      // Wages after LOP, without one-off non-wage earnings (leave encashment, fine refunds).
      const earnedGross=Math.max(0,result.grossEarnings-encashTotal-refundTotal-(result.lines.find(l=>l.code==="LOP")?.amount??0));
      const pfBase=pfWages(basic,components);
      // Employer LWF follows the published rule only (none without one).
      const overrides = {
        nonWage: encashTotal,
        // Employer share of benefit premiums and EDLI / PF admin charges: the
        // payslip's cost to company (payslip-view.ts) counts them, so the
        // stored employer cost (contractor invoice reconciliation) does too.
        benefitsEmployer: Math.round(employerBenefits.reduce((sum, b) => sum + b.employer, 0) * 100) / 100,
        pfExtras: Math.round(((result.statutory?.edli ?? 0) + (result.statutory?.adminCharges ?? 0)) * 100) / 100,
        ...(stat ? { pf: stat.employer.pf, esi: stat.employer.esi, esiContinuing: stat.employer.esiContinuing, pfMember: stat.employer.pfMember, ptFromRule: stat.employer.ptFromRule,
          welfareEmployer: stat.employer.lwfRule ? result.statutory?.lwfEmployer ?? 0 : 0 } : {}),
      };
      const cost=policy?employerCosts(policy.t,pfBase,gross,pfBase*Math.max(0,1-lopFraction),earnedGross,overrides):null;
      const statutory = result.statutory ? {
        ...result.statutory, on: statutoryOn, state,
        rateSource: { ...result.statutory.rateSource, minWage: minWage?.checked ? minWage.source : minWage?.source ? `not checked (${minWage.source})` : "no published rule" },
        minWage,
      } : undefined;
      const suspension = suspendedDays.length ? {
        days: suspendedDays.map((day) => day.date), countsAsLop: policy6.suspensionCountsAsLop,
        cases: [...new Set(suspendedDays.map((day) => day.caseNo))], subsistence,
      } : null;
      for (const warning of slipWarnings) warnings.push(`${employee.employeeCode}: ${warning}`);
      if (book && !state && (result.lines.find((l) => l.code === "PT")?.amount ?? 0) > 0) noStatePt.push({ code: employee.employeeCode, plant: employee.location?.name ?? "no plant" });
      payslipData.push({
        payrollRunId: run.id, employeeId: employee.id, locationId: employee.locationId ?? null, workedDays: result.workedDays,
        paidDays: result.paidDays, lopDays: result.lopDays, grossEarnings: result.grossEarnings,
        otPay: result.otPay, lateDeduction: late.deductionAmount,
        totalDeductions: result.totalDeductions, netPay: result.netPay,
        componentsJson: { ...result, ...(statutory ? { statutory } : {}), cost, policyId:version?.id??null,
          ...(employerBenefits.length ? { employerBenefits } : {}), ...(slipWarnings.length ? { warnings: slipWarnings } : {}),
          ...(minWage ? { minWage } : {}), ...(suspension ? { suspension } : {}), ...(fineRecoveries.length ? { fineRecoveries } : {}),
          inputs: { contractorId:employee.contractorMonths[0]?.contractorId ?? null, employeeCode: employee.employeeCode, basic, components, workDates: [...workDates], unpaidDays: unpaidEmployedDays, effectiveLate, buckets,
            ...(otRule && buckets.length ? { otRule } : {}), ...(otExcessNote ? { otStatutoryExcess: { ...otExcess, rule: otTerms } } : {}), advanceDueIds: recovered.map(d=>d.id), advanceDuesDeferred: employeeDues.length - recovered.length,
            ...(canteenLinks.has(employee.id) ? { canteenEntryIds: canteenLinks.get(employee.id) } : {}),
            ...(canteenOld && canteenLinks.get(employee.id)?.includes(canteenOld.entryIds[0]) ? { canteenArrearsEntryIds: canteenOld.entryIds } : {}),
            ...(encashed.length ? { leaveEncashmentIds: encashed.map((row) => row.id) } : {}) } } as unknown as Prisma.InputJsonObject,
      });
      totalGross += result.grossEarnings;
      totalNet += result.netPay;
      totalOt += result.otPay;
    }

    const codeList = (codes: string[]) => `${codes.slice(0, 20).join(", ")}${codes.length > 20 ? ", ..." : ""}`;
    // PT/LWF returns are filed by plant state (statutory-files.ts slipState).
    if (noStatePt.length) {
      const plants = [...new Set(noStatePt.map((row) => row.plant))];
      warnings.push(`Professional tax was deducted for ${noStatePt.length} employee(s) at a plant with no State/UT (${plants.join(", ")}): ${codeList(noStatePt.map((row) => row.code))}. Their PT came from the compensation schedule slabs, and the PT return is filed by plant state. Set the state in Settings → Plants, then discard and recalculate before approval.`);
    }
    // An old-regime choice without a published old-regime rule is never
    // computed silently with the new-regime settings slabs.
    if (taxNotComputed.length) {
      const old = taxNotComputed.filter((row) => row.regime === "OLD").map((row) => row.code);
      const other = taxNotComputed.filter((row) => row.regime !== "OLD").map((row) => row.code);
      if (old.length) warnings.push(`Income tax rule missing: ${old.length} employee(s) chose the old regime but FY ${fyOf(month)} has no published old-regime income tax rule: ${codeList(old)}. Their TDS is only the company-settings estimate (new-regime slabs), not old-regime tax. Publish the old-regime rule under Statutory rules (Income tax), then discard and recalculate before approval.`);
      if (other.length) warnings.push(`Income tax rule missing: TDS for ${other.length} employee(s) used the company-settings estimate (no published rule for their regime in FY ${fyOf(month)}): ${codeList(other)}.`);
    }
    // Contract workers off every roster: the provider invoice for the month
    // can only reconcile workers on its roster, and the roster locks once
    // this month's payroll is calculated.
    const offRoster = employees.filter((e) => e.employmentType === "CONTRACT" && !e.contractorMonths.length).map((e) => e.employeeCode);
    if (offRoster.length && await db.contractor.count({ where: { companyId: session.companyId, isActive: true } })) {
      warnings.push(`${offRoster.length} contract employee(s) are not on any contractor roster for ${month}: ${codeList(offRoster)}. Their provider's invoice for ${month} cannot be approved for them, and the roster locks once payroll is calculated. To bill them, discard this calculation, assign them under Contractors for ${month}, and recalculate.`);
    }

    // Company policy payrollRules.minWage.block: a payslip below the notified
    // minimum wage stops the calculation instead of only warning.
    if (blockOnMinWage && belowMinimum.length) {
      throw new ApiError(409, `Minimum wage policy blocks this payroll: ${belowMinimum.length} payslip(s) are below the notified minimum wage: ${belowMinimum.slice(0, 20).join(", ")}${belowMinimum.length > 20 ? ", ..." : ""}. Correct the salaries, or change the minimum-wage policy in payroll settings.`);
    }

    // Refresh the PROCESSING heartbeat before the final transaction so the
    // 30-minute staleness window measures inactivity, not total run time.
    await writeRun(session.companyId, month, (tx) => tx.payrollRun.update({ where: { id: run.id }, data: { status: "PROCESSING" } }));

    const finalRun = await db.$transaction(async (tx) => {
      // Period first (claimPeriod), before any guarded write: the closing run
      // update's trigger claims the same key, so it is a re-lock, never an
      // S -> X upgrade or a wait while holding the run row.
      await claimPeriod(tx, session.companyId, month);
      return withTxFlag(tx, "payroll_write", async () => {
        // The database payroll guard permits only this transaction to materialize payroll outputs.
        if(allocatedDues.length){
          const allocated=await tx.advanceDue.updateMany({where:{id:{in:allocatedDues.map(d=>d.id)},runId:null,settlementId:null},data:{runId:run.id}});
          if(allocated.count!==allocatedDues.length)throw new ApiError(409,"Advance schedule changed");
        }
        if (generatedAttendance.length) await tx.attendanceRecord.createMany({ data: generatedAttendance, skipDuplicates: true });
        if (payslipData.length) await tx.payslip.createMany({ data: payslipData });
        const payslips = await tx.payslip.findMany({ where: { payrollRunId: run.id }, select: { id: true, employeeId: true } });
        // Bill canteen entries and apply encashments to their employee's payslip,
        // only rows still unlinked: anything changed since the snapshot refuses the run.
        const canteenIds = [...canteenLinks.values()].flat();
        if (canteenIds.length) {
          const linked = await tx.$executeRaw`UPDATE CanteenConsumption c JOIN Payslip p ON p.employeeId = c.employeeId SET c.payslipId = p.id
            WHERE p.payrollRunId = ${run.id} AND c.id IN (${Prisma.join(canteenIds)})
              AND c.companyId = ${session.companyId} AND c.payslipId IS NULL AND c.exitCaseId IS NULL`;
          if (linked !== canteenIds.length) throw new ApiError(409, "Canteen entries changed while payroll was calculating; calculate again");
        }
        // Fine instalments: re-check each case under a row lock against what
        // other calculated or approved runs recovered meanwhile, then record them.
        const fineRows = payslips.flatMap((payslip) => (fineLinks.get(payslip.employeeId) ?? []).map((fine) => ({
          companyId: session.companyId, caseId: fine.caseId, employeeId: payslip.employeeId, payslipId: payslip.id, amount: fine.amount,
        })));
        if (fineRows.length) {
          const caseIds = [...new Set(fineRows.map((row) => row.caseId))];
          const cases = await tx.$queryRaw<{ id: string; fineAmount: Prisma.Decimal | null; action: string | null; status: string; pendingAppeals: bigint | number }[]>`
            SELECT c.id, c.fineAmount, c.action AS action, c.status AS status,
              (SELECT COUNT(*) FROM DisciplinaryAppeal a WHERE a.caseId = c.id AND a.status = 'PENDING') AS pendingAppeals
            FROM DisciplinaryCase c WHERE c.id IN (${Prisma.join(caseIds)}) AND c.companyId = ${session.companyId} FOR UPDATE OF c`;
          // Earlier = other calculated or approved runs, plus full and final settlements not rejected.
          const before = await tx.fineRecovery.groupBy({ by: ["caseId"], _sum: { amount: true },
            where: { caseId: { in: caseIds }, ...settledFineRecoveries(run.id) } });
          for (const kase of caseIds.map((id) => cases.find((row) => row.id === id))) {
            const now = fineRows.filter((row) => row.caseId === kase?.id).reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
            const earlier = Math.round(Number(before.find((row) => row.caseId === kase?.id)?._sum.amount ?? 0) * 100);
            const isFine = !!kase && kase.action === "FINE" && (FINE_STATUSES as readonly string[]).includes(kase.status);
            const owed = isFine ? Math.round(Number(kase!.fineAmount ?? 0) * 100) : 0;
            // A recovery needs a final fine with room left; a refund must bring
            // the net recovered exactly back to what is owed.
            const ok = !!kase && Number(kase.pendingAppeals) === 0 && (now > 0 ? isFine && earlier + now <= owed : earlier + now === owed);
            if (!ok) throw new ApiError(409, "Disciplinary fines changed while payroll was calculating; calculate again");
          }
          await tx.fineRecovery.createMany({ data: fineRows });
        }
        const encashmentIds = [...encashmentLinks.values()].flat();
        if (encashmentIds.length) {
          const applied = await tx.$executeRaw`UPDATE LeaveEncashment e JOIN Payslip p ON p.employeeId = e.employeeId
            SET e.payslipId = p.id, e.status = 'APPLIED', e.updatedAt = UTC_TIMESTAMP(3)
            WHERE p.payrollRunId = ${run.id} AND e.id IN (${Prisma.join(encashmentIds)}) AND e.companyId = ${session.companyId}
              AND e.context = 'IN_SERVICE' AND e.status = 'APPROVED' AND e.payslipId IS NULL AND e.exitCaseId IS NULL`;
          if (applied !== encashmentIds.length) throw new ApiError(409, "Leave encashments changed while payroll was calculating; calculate again");
        }
        const holdsAttached = await attachHoldsToRun(tx, session.companyId, month, payslips);
        // Allocate OT without marking it paid grouped by (payslip, capped minutes) so a month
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
            data: { payableMinutes: group.minutes, payslipId: group.payslipId },
          });
        }
        await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PAYROLL_COMPLETED", entity: "PayrollRun", entityId: run.id, metaJson: { month, employees: payslipData.length, totalNet: Number(totalNet.toFixed(2)) } } });
        return tx.payrollRun.update({
          where: { id: run.id },
          data: {
            status: "COMPLETED", processedById: session.sub, processedAt: new Date(),
            totalsJson: {
              employees: payslipData.length, totalGross: Number(totalGross.toFixed(2)),
              totalNet: Number(totalNet.toFixed(2)), totalOtPay: Number(totalOt.toFixed(2)),
              absencesMaterialized: generatedAttendance.filter((row) => row.status === "ABSENT").length,
              advanceDuesDeferred: deferredDues,
              calculationVersion: 3,
              settingsSnapshot: settings as unknown as Prisma.InputJsonObject,
              statutoryOn,
              canteenEntriesBilled: canteenIds.length, leaveEncashmentsApplied: encashmentIds.length, holdsAttached,
              fineRecoveries: fineRows.filter((row) => row.amount > 0).length, fineRefunds: fineRows.filter((row) => row.amount < 0).length, belowMinimumWage: belowMinimum.length,
              ...(warnings.length ? { warnings: warnings.slice(0, 500), warningCount: warnings.length } : {}),
            },
          },
        });
      });
    }, { timeout: 60_000 });

    return Response.json({ run: finalRun, payslips: payslipData.length, totalNet: Number(totalNet.toFixed(2)) });
  } catch (error) {
    logError("payroll", error, { month, companyId: session.companyId });
    await writeRun(session.companyId, month, (tx) => tx.payrollRun.update({
      where: { id: run.id },
      data: { status: "FAILED", totalsJson: { error: "Payroll processing failed; review server logs and retry after deleting this failed run." } },
    })).catch(() => undefined);
    if (error instanceof ApiError) return jsonError(error.message, error.status);
    return jsonError("Payroll failed safely; no payslips or overtime payments were committed", 500);
  }
});

const transition = z.discriminatedUnion('action', [
  z.object({ id: z.string().min(1), action: z.literal('approve') }),
  z.object({ id: z.string().min(1), action: z.literal('record-payment'), reference: z.string().trim().min(3).max(100), bankLedger:z.string().trim().min(1).max(100).optional(), paymentDate:dateOnlySchema.optional() }),
]);

/** COMPLETED means calculation complete, not approved or paid. */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth([...PAYROLL_ROLES]);
  const parsed = transition.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError('Provide a valid run and decision or payment reference');
  const input = parsed.data;
  await requirePermission(session, input.action === 'approve' ? 'payroll.approve' : 'payroll.pay', 'COMPANY');
  await assertCompanyWide(session, input.action === 'approve' ? 'Payroll approval' : 'Recording salary payment');
  const companyId = session.companyId;
  const held = await db.$transaction(async tx => {
    const target = await tx.payrollRun.findFirst({ where: { id: input.id, companyId }, select: { month: true } });
    if (input.action === 'record-payment' && target) {
      // Same lock as salary holds (salary-hold.ts) before the payment is
      // recorded and heldPayslipIds read: a hold requested meanwhile either
      // commits first and is held out of the batch, or sees the month paid.
      // Taken before the period key, the order salary holds use.
      await lockMonth(tx, companyId, target.month);
    }
    // Period key before the run row (claimPeriod).
    if (target) await claimPeriod(tx, companyId, target.month);
    const where = { id: input.id, companyId, paidAt: null };
    const now = new Date();
    if(input.action==="approve"&&process.env.NODE_ENV==="production"){
      const company=await tx.company.findUniqueOrThrow({where:{id:companyId},select:{country:true}});
      if(company.country==="IN"){
        const slips=await tx.payslip.findMany({where:{payrollRunId:input.id,payrollRun:{companyId}},select:{componentsJson:true}});
        if(!slips.length||slips.some(s=>!(s.componentsJson as {policyId?:string})?.policyId))throw new ApiError(409,"Indian payroll approval requires a reviewed compensation schedule for every employee");
      }
    }
    if (input.action === "approve") {
      // Company policy payrollRules.minWage.block also stops approval of a run
      // calculated before the policy was turned on.
      const settings = await getCompanySettings(companyId, tx);
      if (minWageBlocks(settings.payrollRules)) {
        const below = await tx.payslip.findMany({ where: { payrollRunId: input.id, payrollRun: { companyId }, componentsJson: { path: "$.minWage.belowMinimum", equals: true } }, select: { componentsJson: true } });
        if (below.length) {
          const codes = below.map((slip) => (slip.componentsJson as { inputs?: { employeeCode?: string } } | null)?.inputs?.employeeCode ?? "?");
          throw new ApiError(409, `Minimum wage policy blocks approval: ${below.length} payslip(s) are below the notified minimum wage (${codes.slice(0, 20).join(", ")}). Correct the salaries and recalculate, or change the minimum-wage policy in payroll settings.`);
        }
      }
    }
    if(input.action==='record-payment'&&(input.bankLedger||input.paymentDate)){
      if(!input.bankLedger||!input.paymentDate)throw new ApiError(400,'Provide both payment date and Tally bank ledger');
      const settings=await getCompanySettings(companyId,tx);
      if(input.paymentDate>todayISO(now,settings.timezone))throw new ApiError(400,'Future payments cannot be recorded');
    }
    const result = input.action === 'approve'
      ? await tx.payrollRun.updateMany({
          where: { ...where, status: 'COMPLETED', approvedAt: null, processedById: { not: session.sub } },
          data: { status: 'LOCKED', approvedById: session.sub, approvedAt: now },
        })
      : await tx.payrollRun.updateMany({
          where: { ...where, status: 'LOCKED', approvedAt: { not: null } },
          data: { paidAt: now, paymentReference: input.reference, bankLedger:input.bankLedger, paymentDate:input.paymentDate?new Date(input.paymentDate):null },
        });
    if (!result.count) throw new ApiError(409, 'Check run status. Approval requires an administrator other than the preparer.');
    // Payslips under a live salary hold stay out of the bank payment, and
    // their overtime is not marked paid; the list is kept on the run.
    let heldIds: string[] = [];
    if (input.action === 'record-payment') {
      heldIds = await heldPayslipIds(tx, input.id);
      const keptOut = heldIds;
      await withTxFlag(tx, "payroll_write", async () => {
        await tx.overtimeLog.updateMany({ where: { companyId, payslip: { payrollRunId: input.id, ...(keptOut.length ? { id: { notIn: keptOut } } : {}) }, payableMinutes: { gt: 0 } }, data: {status: 'PAID'} });
        const paid = await tx.payrollRun.findUniqueOrThrow({ where: { id: input.id }, select: { totalsJson: true } });
        const totals = paid.totalsJson && typeof paid.totalsJson === 'object' && !Array.isArray(paid.totalsJson) ? paid.totalsJson as Prisma.JsonObject : {};
        await tx.payrollRun.update({ where: { id: input.id }, data: { totalsJson: { ...totals, heldPayslipIds: keptOut } } });
      });
    }
    await tx.auditLog.create({ data: {companyId, userId: session.sub, entity: 'PayrollRun', entityId: input.id,
      action: input.action === 'approve' ? 'PAYROLL_APPROVED' : 'PAYROLL_PAYMENT_RECORDED', metaJson: input.action === 'record-payment' ? { ...input, heldPayslipIds: heldIds } : input} });
    return heldIds;
  });
  return Response.json(input.action === 'record-payment' ? { ok: true, heldPayslipIds: held } : { ok: true });
});
