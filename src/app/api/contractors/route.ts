import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, ApiError } from "@/lib/api";
import { monthSchema, validMonth } from "@/lib/validation";
import { monthStart, monthEnd } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { requireModule } from "@/lib/modules";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { withTxRetry } from "@/lib/tx-retry";

/**
 * Labour providers and their monthly rosters: contractors.manage (default
 * ADMIN and HR). Workers are employees, so the roster shows and accepts only
 * employees inside the caller's scope (a plant-limited user sees its plants).
 * Provider logins (see ./account) need the COMPANY scope; `canManageLogins`
 * tells the page.
 */
async function managerScope() {
  const session = await requireAuth();
  const scope = await requirePermission(session, "contractors.manage", "PLANT");
  return { session, scope, employees: await scopedEmployeeWhere(session, scope) };
}

const profile = z.object({
  name: z.string().trim().min(2).max(150),
  contactPerson: z.string().trim().max(120),
  phone: z.string().trim().max(30),
  licenseNo: z.string().trim().max(80),
});
const id = z.string().min(1);
const mutation = z.discriminatedUnion("action", [
  profile.extend({ action: z.literal("create") }),
  profile.extend({ action: z.literal("edit"), id }),
  z.object({ action: z.literal("activate"), id, active: z.boolean() }),
  z.object({ action: z.literal("assign"), id, month: monthSchema, code: z.string().trim().min(1) }),
  z.object({ action: z.literal("remove"), id, month: monthSchema, workerId: id }),
]);

export const GET = handle(async (req) => {
  const { session, scope, employees } = await managerScope();
  const { companyId } = session;
  await requireModule(companyId);
  const params = new URL(req.url).searchParams;
  const contractorId = params.get("id");
  const month = params.get("month") ?? "";
  if (!validMonth(month)) return jsonError("Select a month");
  const contractors = await db.contractor.findMany({
    where: { companyId },
    orderBy: { name: "asc" },
    select: { id: true, name: true, contactPerson: true, phone: true, licenseNo: true, isActive: true },
  });
  const canManageLogins = scope === "COMPANY";
  if (!contractorId) return Response.json({ contractors, workers: [], canManageLogins });
  if (!contractors.some((c) => c.id === contractorId)) return jsonError("Contractor not found", 404);
  const start = monthStart(month);
  const workers = await db.contractorWorker.findMany({
    where: { contractorId, date: start, isActive: true, employee: { companyId, AND: [employees] } },
    orderBy: { name: "asc" },
    select: {
      id: true,
      employee: {
        select: {
          employeeCode: true,
          firstName: true,
          lastName: true,
          department: { select: { name: true } },
          attendance: {
            where: { companyId, date: { gte: start, lte: monthEnd(month) } },
            select: { status: true, workedMinutes: true, otMinutes: true },
          },
          payslips: {
            where: { payrollRun: { companyId, month } },
            select: {
              grossEarnings: true,
              totalDeductions: true,
              netPay: true,
              otPay: true,
              payrollRun: { select: { approvedAt: true, paidAt: true } },
            },
          },
        },
      },
    },
  });
  const rows = workers.map((w) => {
    const e = w.employee!;
    const slip = e.payslips[0];
    return {
      workerId: w.id,
      code: e.employeeCode,
      name: `${e.firstName} ${e.lastName}`,
      department: e.department?.name ?? "",
      workedDays: e.attendance.filter((r) => r.workedMinutes > 0).length,
      absent: e.attendance.filter((r) => r.status === "ABSENT").length,
      leave: e.attendance.filter((r) => r.status === "ON_LEAVE").length,
      otMinutes: e.attendance.reduce((sum, r) => sum + r.otMinutes, 0),
      gross: slip?.grossEarnings ?? null,
      otPay: slip?.otPay ?? null,
      deductions: slip?.totalDeductions ?? null,
      net: slip?.netPay ?? null,
      status: !slip
        ? "Not calculated"
        : slip.payrollRun.paidAt
          ? "Paid"
          : slip.payrollRun.approvedAt
            ? "Approved"
            : "Calculated",
    };
  });
  return Response.json({ contractors, workers: rows, canManageLogins });
});

export const POST = handle(async (req) => {
  const { session, employees } = await managerScope();
  const { companyId, sub } = session;
  await requireModule(companyId);
  const parsed = mutation.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Check contractor fields, employee code and month");
  const d = parsed.data;
  const result = await withTxRetry(() => db.$transaction(
    async (tx) => {
      const contractor =
        d.action === "create"
          ? await tx.contractor.create({
              data: {
                companyId,
                name: d.name,
                contactPerson: d.contactPerson,
                phone: d.phone,
                licenseNo: d.licenseNo,
              },
            })
          : await tx.contractor.findFirst({ where: { id: d.id, companyId } });
      if (!contractor) throw new ApiError(404, "Contractor not found");
      const id = contractor.id;
      let workerId: string | undefined;
      if (d.action === "edit")
        await tx.contractor.update({
          where: { id },
          data: { name: d.name, phone: d.phone, licenseNo: d.licenseNo, contactPerson: d.contactPerson },
        });
      if (d.action === "activate") await tx.contractor.update({ where: { id }, data: { isActive: d.active } });
      if (d.action === "assign") {
        if (!contractor.isActive) throw new ApiError(409, "Activate the contractor before assigning workers");
        const date = monthStart(d.month);
        const employee = await tx.employee.findFirst({
          where: {
            companyId,
            employeeCode: d.code,
            employmentType: "CONTRACT",
            AND: [employees],
            dateOfJoining: { lte: monthEnd(d.month) },
            OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: date } }],
          },
        });
        if (!employee)
          throw new ApiError(404, "No contract employee with this code employed during the selected month");
        if (await tx.contractorWorker.count({ where: { employeeId: employee.id, date, isActive: true } }))
          throw new ApiError(409, "Worker already assigned for this month");
        const worker = await tx.contractorWorker.create({
          data: {
            contractorId: id,
            date,
            employeeId: employee.id,
            name: `${employee.firstName} ${employee.lastName}`,
          },
        });
        workerId = worker.id;
      }
      if (d.action === "remove") {
        const claim = await tx.contractorWorker.updateMany({
          where: { contractorId: id, id: d.workerId, date: monthStart(d.month), isActive: true, ...(Object.keys(employees).length ? { employee: { AND: [employees] } } : {}) },
          data: { isActive: false },
        });
        if (!claim.count) throw new ApiError(409, "Assignment changed; refresh the roster");
        workerId = d.workerId;
      }
      await writeAudit(
        {
          companyId,
          userId: sub,
          action: `CONTRACTOR_${d.action.toUpperCase()}`,
          entity: "Contractor",
          entityId: id,
          meta: {
            workerId: workerId ?? null,
            month: "month" in d ? d.month : null,
            active: "active" in d ? d.active : null,
          },
        },
        tx,
      );
      return { id };
    },
    { isolationLevel: "Serializable" },
  ));
  return Response.json(result);
});
