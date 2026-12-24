import type { Prisma } from "@prisma/client";
import PDFDocument from "pdfkit";
import { z } from "zod";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { dateOnlyInTimeZone, todayISO } from "@/lib/utils";
import {
  gratuityPreview,
  assertGratuityAmount,
} from "@/lib/settlement-gratuity";
import { dateOnlySchema } from "@/lib/validation";
import { closeSeparationForSettlement, settlementPrefill } from "@/lib/handlers/separation";
import {
  OVERRIDABLE_FIELDS, computeFnf, fnfPreview, missingOverrideReasons, reserveEncashmentDays, settleReservedDays, type OverridableField,
} from "@/lib/encashment";
import { computeFnfTax, type StoredFnfTax } from "@/lib/settlement-tax";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { withTxRetry } from "@/lib/tx-retry";

const text = z.string().trim().min(1).max(500);
const money = z.number().nonnegative().max(99999999).multipleOf(0.01);
// 'compute' is a read-only preview: it never writes an exit case. The reviewer
// still enters the approved amount, and it may not exceed the statutory figure.
const computeSchema = z.object({ action: z.literal("compute"), code: text });
// A figure that differs from the computed one needs its reason (stored in the breakdown).
const reason = z.string().trim().min(3).max(500);
const reasons = z.object(Object.fromEntries(OVERRIDABLE_FIELDS.map((f) => [f, reason.optional()])) as Record<OverridableField, z.ZodOptional<typeof reason>>)
  // Reason when the asset recovery deducted differs from the approved recoveries,
  // and when the TDS deducted differs from the computed TDS.
  .extend({ assetRecovery: reason.optional(), tds: reason.optional() });
// Exempt parts of gratuity (s.10(10)) and leave encashment (s.10(10AA)): needs
// confirmation, so taxable unless HR enters the exempt amount with its basis.
const exemptions = z.object({ gratuity: money.default(0), leave: money.default(0), basis: z.string().trim().max(500).optional() });
const FIELD_LABELS: Record<OverridableField, string> = { salary: "unpaid salary", leave: "leave encashment", notice: "notice recovery", noticePay: "notice pay", gratuity: "gratuity" };
const action = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("prepare"),
    code: text,
    receiver: text,
    pendingWork: text,
    assets: text,
    access: text,
    clearance: text,
    arrears: money,
    leave: money,
    overtime: money,
    bonus: money,
    gratuity: money,
    other: money,
    notice: money,
    deductions: money,
    gratuityBasis: text,
    // Added with computed F&F; optional so earlier clients keep working.
    salary: money.default(0),
    noticePay: money.default(0),
    // Approved asset recoveries deducted; omitted = the approved total (computed.assets.amount).
    assetRecovery: money.optional(),
    // TDS to deduct; omitted = the computed TDS (0 when it cannot be computed).
    tds: money.optional(),
    exemptions: exemptions.optional(),
    reasons: reasons.optional(),
  }),
  z.object({
    action: z.literal("review"),
    id: text,
    approve: z.boolean(),
    note: text,
  }),
  z.object({
    action: z.literal("pay"),
    id: text,
    reference: text,
    paidOn: dateOnlySchema,
  }),
  // A negative net is owed by the employee: it is closed by recording the
  // repayment actually received, never by "paying" a negative amount.
  z.object({
    action: z.literal("recover"),
    id: text,
    reference: text,
    paidOn: dateOnlySchema,
  }),
  computeSchema,
]);
const employee = {
  select: {
    employeeCode: true,
    firstName: true,
    lastName: true,
    dateOfJoining: true,
  },
};

type Session = Awaited<ReturnType<typeof requireAuth>>;

/** Employees whose settlements the session may see or act on: prepare or approve scope, narrowed by plant. */
async function settlementEmployees(session: Session, permission?: "settlements.prepare" | "settlements.approve") {
  if (permission) return scopedEmployeeWhere(session, await requirePermission(session, permission, "PLANT"));
  const [prepare, approve] = await Promise.all([permissionScope(session, "settlements.prepare"), permissionScope(session, "settlements.approve")]);
  if (prepare === "NONE" && approve === "NONE") await requirePermission(session, "settlements.prepare", "PLANT");
  const parts = await Promise.all([prepare, approve].filter((s) => s !== "NONE").map((s) => scopedEmployeeWhere(session, s)));
  // An empty fragment means "everyone in the company"; it would not match inside OR.
  if (parts.some((p) => Object.keys(p).length === 0)) return {};
  return parts.length === 1 ? parts[0] : { OR: parts };
}

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { companyId, sub, role } = session;
  const scope = await settlementEmployees(session);
  const params = new URL(req.url).searchParams,
    id = params.get("id");
  // ?prefill=CODE: last day, notice and waiver from the relieved separation,
  // for the prepare form. Read-only; prepare still uses the recorded leaving date.
  const prefillCode = params.get("prefill")?.trim();
  if (prefillCode) {
    const e = await db.employee.findFirst({
      where: { companyId, employeeCode: prefillCode.toUpperCase(), AND: [scope] },
      select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfLeaving: true },
    });
    if (!e) return jsonError("Employee not found", 404);
    return Response.json({
      employee: { ...e, id: undefined },
      lastDay: e.dateOfLeaving ? e.dateOfLeaving.toISOString().slice(0, 10) : null,
      separation: await settlementPrefill(db, companyId, e.id),
    });
  }
  const rows = await db.exitCase.findMany({
    where: { employee: allOf({ companyId }, scope), ...(id ? { id } : {}) },
    include: { employee },
    orderBy: { createdAt: "desc" },
  });
  if (!id) return Response.json({ rows, admin: role === "ADMIN", sub });
  const r = rows[0];
  if (!r) return jsonError("Settlement not found", 404);
  const handover = params.get("type") === "handover";
  const doc = new PDFDocument({ size: "A4", margin: 48 });
  const output = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  doc
    .fontSize(20)
    .text(handover ? "Responsibility handover" : "Full and final settlement")
    .moveDown();
  doc
    .fontSize(12)
    .text(
      `${r.employee.employeeCode} - ${r.employee.firstName} ${r.employee.lastName}`,
    )
    .text(`Last day: ${r.lastDay.toISOString().slice(0, 10)} | ${r.status}`)
    .moveDown();
  for (const [key, value] of flatten(
    (handover ? r.handover : r.breakdown) as Record<string, unknown>,
  ))
    doc.text(`${key}: ${value}`).moveDown(0.5);
  if (!handover)
    doc
      .moveDown()
      .text(
        r.net.isNegative()
          ? `Recoverable from employee INR ${r.net.negated().toFixed(2)} | Recovery received: ${r.paymentRef ?? "Not recorded"}`
          : `Net INR ${r.net.toFixed(2)} | Payment: ${r.paymentRef ?? "Not recorded"}`,
      );
  doc
    .moveDown()
    .text(
      `Prepared by ${r.preparedBy} | Reviewed by ${r.reviewer ?? "Pending"}`,
    );
  doc.end();
  await writeAudit({
    companyId,
    userId: sub,
    entity: "ExitCase",
    entityId: id,
    action: handover ? "HANDOVER_PDF" : "SETTLEMENT_PDF",
  });
  return new Response(new Uint8Array(await output), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${handover ? "handover" : "settlement"}-${id}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
});
export const POST = handle(async (req) => {
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return jsonError("Check clearance references and all settlement amounts");
  const d = parsed.data;
  const session = await requireAuth(
    d.action === "prepare" || d.action === "compute"
      ? ["ADMIN", "HR"]
      : ["ADMIN"],
  );
  const { companyId, sub, employeeId } = session;
  const scope = await settlementEmployees(
    session,
    d.action === "prepare" || d.action === "compute" ? "settlements.prepare" : "settlements.approve",
  );
  if (d.action === "compute") {
    if (!(await db.employee.count({ where: { companyId, employeeCode: d.code, AND: [scope] } })))
      return jsonError("Employee not found", 404);
    return Response.json(await fnfPreview(companyId, d.code));
  }
  const today = dateOnlyInTimeZone(
    new Date(),
    (await getCompanySettings(companyId)).timezone,
  );
  await withTxRetry(() => db.$transaction(
    async (tx) => {
      let id: string;
      let meta: Record<string, unknown> | undefined;
      if (d.action === "prepare") {
        const e = await tx.employee.findFirst({
          where: {
            companyId,
            employeeCode: d.code,
            status: "EXITED",
            dateOfLeaving: { lte: today },
            AND: [scope],
          },
        });
        if (!e?.dateOfLeaving || e.id === employeeId)
          throw new ApiError(
            409,
            "Select another exited employee with a recorded last working day",
          );
        // Serialize settlement preparation per employee, then allow only one
        // pending, approved or paid settlement per tenure. The partial unique
        // index exit_case_once only covers the same last day, so correcting
        // the leaving date must not open a second gratuity/leave/notice payout.
        await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${e.id} FOR UPDATE`;
        const settled = await tx.exitCase.findFirst({
          where: {
            employeeId: e.id,
            OR: [{ status: { not: "REJECTED" } }, { paidAt: { not: null } }],
            lastDay: { gte: e.dateOfJoining },
          },
          select: { status: true },
        });
        if (settled)
          throw new ApiError(
            409,
            `A ${settled.status.toLowerCase()} settlement already exists for this employee. Reject it before preparing another.`,
          );
        const receiver = await tx.employee.findFirst({
          where: { companyId, employeeCode: d.receiver, status: "ACTIVE" },
        });
        if (!receiver)
          throw new ApiError(400, "Active receiving employee required");
        if (
          await tx.assetAssignment.count({
            where: { employeeId: e.id, returnedAt: null },
          })
        )
          throw new ApiError(409, "Return assigned assets before clearance");
        const lastDay = e.dateOfLeaving,
          month = lastDay.toISOString().slice(0, 7);
        const slip = await tx.payslip.findFirst({
          where: {
            employeeId: e.id,
            payrollRun: { companyId, month, paidAt: { not: null } },
          },
        });
        if (
          !slip ||
          (await tx.payslip.count({
            where: { employeeId: e.id, payrollRun: { paidAt: null } },
          }))
        )
          throw new ApiError(
            409,
            "Complete final-month and pending payroll payments first. Enter only additional amounts here.",
          );
        const dues = await tx.advanceDue.findMany({
          where: { employeeId: e.id, runId: null, settlementId: null },
        });
        const advance = dues.reduce(
          (sum, r) => sum + Math.round(Number(r.amount) * 100),
          0,
        );
        // Gratuity is capped at the statutory figure computed from verified records:
        // a reviewer may pay less (or nothing) but never more than the Act allows.
        const gratuity = await gratuityPreview(companyId, e.employeeCode, tx);
        assertGratuityAmount(d.gratuity, gratuity.amount);
        // Notice served, waived and short, from the relieved separation (if any).
        const separation = await settlementPrefill(tx, companyId, e.id);
        // Computed figures; HR may enter different ones, each with a reason.
        const computed = await computeFnf(tx, { companyId, employeeId: e.id, lastDay, separation, gratuity });
        const overrideReasons = { ...d.reasons, gratuity: d.reasons?.gratuity ?? d.gratuityBasis };
        const entered = { salary: d.salary, leave: d.leave, notice: d.notice, noticePay: d.noticePay, gratuity: d.gratuity };
        const missing = missingOverrideReasons(computed, entered, overrideReasons);
        if (missing.length)
          throw new ApiError(
            409,
            `Give a reason for changing the computed ${missing.map((f) => `${FIELD_LABELS[f]} (computed INR ${computed.fields[f].amount!.toFixed(2)})`).join(", ")}`,
          );
        const overrides: Record<string, string> = Object.fromEntries(
          OVERRIDABLE_FIELDS.filter((f) => {
            const amount = computed.fields[f].amount;
            return amount != null && Math.round(entered[f] * 100) !== Math.round(amount * 100);
          }).map((f) => [f, overrideReasons[f]!]),
        );
        // Asset recovery: only APPROVED recoveries may be deducted, never more
        // than their total; a different figure needs a reason. Recoveries still
        // awaiting approval must be decided (or cancelled) first.
        const assetDue = computed.assets.amount;
        const assetRecovery = d.assetRecovery ?? assetDue;
        if (computed.assets.pending.length)
          throw new ApiError(409, `Decide the ${computed.assets.pending.length} asset recovery approval(s) still pending before preparing the settlement`);
        if (Math.round(assetRecovery * 100) > Math.round(assetDue * 100))
          throw new ApiError(409, `The asset recovery cannot exceed the approved recoveries (INR ${assetDue.toFixed(2)})`);
        if (Math.round(assetRecovery * 100) !== Math.round(assetDue * 100)) {
          if (!d.reasons?.assetRecovery?.trim())
            throw new ApiError(409, `Give a reason for changing the approved asset recovery (computed INR ${assetDue.toFixed(2)})`);
          overrides.assetRecovery = d.reasons.assetRecovery.trim();
        }
        // Income tax on the entered taxable figures (see src/lib/settlement-tax.ts).
        const ex = d.exemptions ?? { gratuity: 0, leave: 0 };
        const inService = computed.inServicePayable.amount;
        if (Math.round(ex.gratuity * 100) > Math.round(d.gratuity * 100))
          throw new ApiError(400, "The exempt gratuity cannot exceed the gratuity paid");
        if (Math.round(ex.leave * 100) > Math.round((d.leave + inService) * 100))
          throw new ApiError(400, "The exempt leave encashment cannot exceed the leave encashment paid");
        if ((ex.gratuity > 0 || ex.leave > 0) && !(ex.basis && ex.basis.length >= 3))
          throw new ApiError(409, "Give the basis for the exempt gratuity / leave encashment (section and how the exempt limit was worked out)");
        const tax = await computeFnfTax(tx, {
          companyId, employeeId: e.id, lastDay,
          amounts: { salary: d.salary, noticePay: d.noticePay, arrears: d.arrears, leave: d.leave, inServiceEncashment: inService, overtime: d.overtime, bonus: d.bonus, gratuity: d.gratuity, other: d.other },
          exempt: ex,
        });
        const tds = d.tds ?? tax.tds ?? 0;
        if (tax.tds != null && Math.round(tds * 100) !== Math.round(tax.tds * 100)) {
          if (!d.reasons?.tds?.trim())
            throw new ApiError(409, `Give a reason for changing the computed TDS (computed INR ${tax.tds.toFixed(2)})`);
          overrides.tds = d.reasons.tds.trim();
        }
        if (tax.tds == null && tds > 0 && d.reasons?.tds?.trim()) overrides.tds = d.reasons.tds.trim();
        const r = computed.recoveries;
        const net =
          ([
            d.salary,
            d.noticePay,
            d.arrears,
            d.leave,
            inService,
            d.overtime,
            d.bonus,
            d.gratuity,
            d.other,
            computed.fineRefunds.amount,
            -d.notice,
            -d.deductions,
            -assetRecovery,
            -r.canteen.amount,
            -r.fines.amount,
            -r.benefits.amount,
            -tds,
          ].reduce((s, v) => s + Math.round(v * 100), 0) -
            advance) /
          100;
        const storedTax: StoredFnfTax = { ...tax, deducted: tds };
        const handover = {
          receiver: `${receiver.employeeCode} ${receiver.firstName} ${receiver.lastName}`,
          pendingWork: d.pendingWork,
          assets: d.assets,
          access: d.access,
          clearance: d.clearance,
        };
        const breakdown = {
          lastPaidSlip: slip.id,
          ...(d.salary ? { salary: d.salary } : {}),
          ...(d.noticePay ? { noticePay: d.noticePay } : {}),
          arrears: d.arrears,
          leave: d.leave,
          overtime: d.overtime,
          bonus: d.bonus,
          gratuity: d.gratuity,
          gratuityBasis: d.gratuityBasis,
          gratuityStatutory: gratuity.amount,
          other: d.other,
          notice: d.notice,
          deductions: d.deductions,
          advance: advance / 100,
          ...(separation
            ? {
                separationType: separation.typeLabel,
                noticeDays: separation.noticeDays,
                noticeWaivedDays: separation.noticeWaivedDays,
                noticeShortfallDays: separation.noticeShortfallDays,
              }
            : {}),
          // Negative net: the employee owes this amount back to the company.
          ...(net < 0 ? { recoverableFromEmployee: -net } : {}),
          // What the system computed (null = not computed) and why HR changed it.
          computed: Object.fromEntries(OVERRIDABLE_FIELDS.map((f) => [f, computed.fields[f].amount])),
          ...(Object.keys(overrides).length ? { overrideReasons: overrides } : {}),
          ...(assetDue || assetRecovery || computed.assets.recoveries.length
            ? {
                assetRecovery,
                assetRecoveryApproved: assetDue,
                assetRecoveryItems: computed.assets.recoveries.map((r) => `${r.assetTag ?? r.name}: INR ${r.amount.toFixed(2)} (${r.reason})`).join("; "),
              }
            : {}),
          ...(computed.heldSalaries.rows.length
            ? { heldSalaryToRelease: computed.heldSalaries.total, heldSalaryMonths: computed.heldSalaries.rows.map((h) => h.month).join(", ") }
            : {}),
          // Paid / recovered automatically with the settlement (computed, linked rows).
          ...(inService ? { inServiceEncashment: inService } : {}),
          ...(r.canteen.amount ? { canteenRecovery: r.canteen.amount, canteenMonths: r.canteen.months.join(", ") } : {}),
          ...(r.fines.amount ? { fineRecovery: r.fines.amount, fineCases: r.fines.lines.map((l) => l.caseNo).join(", ") } : {}),
          ...(r.fines.warnings.length ? { fineWarnings: r.fines.warnings.join("; ") } : {}),
          ...(r.benefits.amount ? { benefitRecovery: r.benefits.amount, benefitPlans: r.benefits.lines.map((l) => l.name).join(", ") } : {}),
          ...(computed.fineRefunds.amount ? { fineRefund: computed.fineRefunds.amount, fineRefundCases: computed.fineRefunds.lines.map((l) => l.caseNo).join(", ") } : {}),
          ...(computed.bonus.minimum != null ? { bonusStatutoryMinimum: computed.bonus.minimum, bonusStatutoryMaximum: computed.bonus.maximum, bonusStatutoryBasis: computed.bonus.working } : {}),
          tds,
          tax: storedTax as unknown as Prisma.InputJsonObject,
        };
        id = (
          await tx.exitCase.create({
            data: {
              employeeId: e.id,
              lastDay,
              preparedBy: sub,
              handover,
              breakdown,
              net,
            },
          })
        ).id;
        meta = { net, recoverableFromEmployee: net < 0, overrides, tds, ...(assetRecovery ? { assetRecovery } : {}) };
        // In-service encashments approved before the exit are paid here (APPLIED on payment).
        if (computed.inServicePayable.rows.length) {
          const linked = await tx.leaveEncashment.updateMany({
            where: { id: { in: computed.inServicePayable.rows.map((row) => row.id) }, companyId, employeeId: e.id, context: "IN_SERVICE", status: "APPROVED", payslipId: null, exitCaseId: null },
            data: { exitCaseId: id },
          });
          if (linked.count !== computed.inServicePayable.rows.length) throw new ApiError(409, "An in-service encashment changed while you were working; compute again");
        }
        // Canteen entries recovered here are no longer billable by payroll.
        if (r.canteen.entryIds.length) {
          const linked = await tx.canteenConsumption.updateMany({
            where: { id: { in: r.canteen.entryIds }, companyId, employeeId: e.id, payslipId: null, exitCaseId: null },
            data: { exitCaseId: id },
          });
          if (linked.count !== r.canteen.entryIds.length) throw new ApiError(409, "Canteen entries changed while you were working; compute again");
        }
        // Fine instalments (positive) and appeal refunds (negative), as on a payslip.
        const fineRows = [
          ...r.fines.lines.map((l) => ({ caseId: l.caseId, amount: l.amount })),
          ...computed.fineRefunds.lines.map((l) => ({ caseId: l.caseId, amount: -l.amount })),
        ];
        if (fineRows.length)
          await tx.fineRecovery.createMany({ data: fineRows.map((row) => ({ companyId, caseId: row.caseId, employeeId: e.id, exitCaseId: id, amount: row.amount })) });
        // Approved recoveries deducted here belong to this settlement until it
        // is rejected (released) or paid / recovered (RECOVERED).
        if (assetRecovery > 0)
          await tx.assetRecovery.updateMany({
            where: { id: { in: computed.assets.recoveries.map((r) => r.id) }, companyId, employeeId: e.id, status: "APPROVED", exitCaseId: null },
            data: { exitCaseId: id },
          });
        // Encashed leave balances (when leave is paid): FNF rows reserve the days
        // until review; approval debits the balance, rejection releases it.
        if (d.leave > 0)
          for (const line of computed.fields.leave.lines) {
            const year = Number(line.basisJson.leaveYear);
            await tx.leaveEncashment.create({
              data: {
                companyId, employeeId: e.id, leaveTypeId: line.leaveTypeId, context: "FNF", days: line.days,
                ratePerDay: line.ratePerDay, amount: line.amount, basisJson: line.basisJson as Prisma.InputJsonObject,
                exitCaseId: id, requestedById: sub, status: "PENDING",
              },
            });
            await reserveEncashmentDays(tx, e.id, line.leaveTypeId, year, line.days);
          }
        if (dues.length)
          await tx.advanceDue.updateMany({
            where: {
              id: { in: dues.map((r) => r.id) },
              runId: null,
              settlementId: null,
            },
            data: { settlementId: id },
          });
      } else {
        id = d.id;
        const row = await tx.exitCase.findFirst({
          where: { id, employee: allOf({ companyId, status: "EXITED" }, scope) },
          include: { employee: true },
        });
        if (
          !row ||
          row.employeeId === employeeId ||
          row.lastDay.getTime() !== row.employee.dateOfLeaving?.getTime()
        )
          throw new ApiError(409, "Check employee exit and approval scope");
        if (d.action === "review") {
          if (row.preparedBy === sub || row.status !== "PENDING")
            throw new ApiError(
              409,
              "Independent review of a pending settlement required",
            );
          await tx.exitCase.update({
            where: { id },
            data: {
              status: d.approve ? "APPROVED" : "REJECTED",
              note: d.note,
              reviewer: sub,
            },
          });
          if (!d.approve) {
            await tx.advanceDue.updateMany({
              where: { settlementId: id },
              data: { settlementId: null },
            });
            // Approved asset recoveries return to the pool for the next settlement.
            await tx.assetRecovery.updateMany({
              where: { exitCaseId: id, status: "APPROVED" },
              data: { exitCaseId: null },
            });
            // So do in-service encashments, canteen entries and fine instalments / refunds.
            await tx.leaveEncashment.updateMany({ where: { exitCaseId: id, context: "IN_SERVICE", status: "APPROVED" }, data: { exitCaseId: null } });
            await tx.canteenConsumption.updateMany({ where: { exitCaseId: id, payslipId: null }, data: { exitCaseId: null } });
            await tx.fineRecovery.deleteMany({ where: { exitCaseId: id } });
          }
          // F&F leave encashment: approval debits the reserved days, rejection releases them.
          for (const enc of await tx.leaveEncashment.findMany({ where: { exitCaseId: id, context: "FNF", status: "PENDING" } })) {
            await settleReservedDays(tx, enc, d.approve ? "APPROVED" : "RELEASED");
            await tx.leaveEncashment.update({ where: { id: enc.id }, data: { status: d.approve ? "APPROVED" : "REJECTED" } });
          }
        } else {
          if (row.status !== "APPROVED" || row.paidAt)
            throw new ApiError(409, "Check approval and payment status");
          const recoverable = row.net.isNegative();
          if (d.action === "pay" && recoverable)
            throw new ApiError(
              409,
              `This settlement is recoverable from the employee (INR ${row.net.negated().toFixed(2)}). Record the repayment received instead of a payment.`,
            );
          if (d.action === "recover" && !recoverable)
            throw new ApiError(
              409,
              "Nothing is recoverable from the employee; record the payment instead",
            );
          if (
            d.paidOn < row.lastDay.toISOString().slice(0, 10) ||
            d.paidOn >
              todayISO(
                new Date(),
                (await getCompanySettings(companyId, tx)).timezone,
              )
          )
            throw new ApiError(
              400,
              d.action === "recover"
                ? "Record only repayments received on or after the last working day"
                : "Record only completed payments on or after the last working day",
            );
          await tx.exitCase.update({
            where: { id },
            data: {
              status: "CLOSED",
              paidAt: new Date(),
              paidOn: new Date(d.paidOn),
              paymentRef: d.reference,
            },
          });
          // FNF encashments and the in-service ones paid with the settlement.
          await tx.leaveEncashment.updateMany({
            where: { exitCaseId: id, context: { in: ["FNF", "IN_SERVICE"] }, status: "APPROVED" },
            data: { status: "APPLIED" },
          });
          // Asset recoveries deducted in this settlement are now recovered.
          const recovered = await tx.assetRecovery.updateMany({
            where: { exitCaseId: id, status: "APPROVED" },
            data: { status: "RECOVERED" },
          });
          if (recovered.count) meta = { assetRecoveriesRecovered: recovered.count };
          // Paid or recovered: the exit is complete, so close the separation.
          await closeSeparationForSettlement(tx, {
            companyId,
            employeeId: row.employeeId,
            exitCaseId: id,
            actorUserId: sub,
            on: d.paidOn,
          });
        }
      }
      await writeAudit(
        {
          companyId,
          userId: sub,
          entity: "ExitCase",
          entityId: id,
          action: `SETTLEMENT_${d.action.toUpperCase()}`,
          meta,
        },
        tx,
      );
    },
    { isolationLevel: "Serializable", maxWait: 10_000, timeout: 30_000 },
  ));
  return Response.json({ ok: true });
});

/** Breakdown entries for the PDF; nested objects print as key.sub lines, null as "not computed". */
function flatten(value: Record<string, unknown>, prefix = ""): [string, string | number][] {
  return Object.entries(value).flatMap(([key, v]): [string, string | number][] =>
    v && typeof v === "object" && !Array.isArray(v)
      ? flatten(v as Record<string, unknown>, `${prefix}${key}.`)
      : [[`${prefix}${key}`, v == null ? "not computed" : typeof v === "number" ? v : String(v)]],
  );
}
