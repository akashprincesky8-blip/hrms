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

const text = z.string().trim().min(1).max(500);
const money = z.number().nonnegative().max(99999999).multipleOf(0.01);
// 'compute' is a read-only preview: it never writes an exit case. The reviewer
// still enters the approved amount, and it may not exceed the statutory figure.
const computeSchema = z.object({ action: z.literal("compute"), code: text });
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

export const GET = handle(async (req) => {
  const { companyId, sub, role } = await requireAuth(["ADMIN", "HR"]);
  const params = new URL(req.url).searchParams,
    id = params.get("id");
  // ?prefill=CODE: last day, notice and waiver from the relieved separation,
  // for the prepare form. Read-only; prepare still uses the recorded leaving date.
  const prefillCode = params.get("prefill")?.trim();
  if (prefillCode) {
    const e = await db.employee.findFirst({
      where: { companyId, employeeCode: prefillCode.toUpperCase() },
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
    where: { employee: { companyId }, ...(id ? { id } : {}) },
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
  for (const [key, value] of Object.entries(
    (handover ? r.handover : r.breakdown) as Record<string, string | number>,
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
  const { companyId, sub, employeeId } = await requireAuth(
    d.action === "prepare" || d.action === "compute"
      ? ["ADMIN", "HR"]
      : ["ADMIN"],
  );
  if (d.action === "compute")
    return Response.json(await gratuityPreview(companyId, d.code));
  const today = dateOnlyInTimeZone(
    new Date(),
    (await getCompanySettings(companyId)).timezone,
  );
  await db.$transaction(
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
        const net =
          ([
            d.arrears,
            d.leave,
            d.overtime,
            d.bonus,
            d.gratuity,
            d.other,
            -d.notice,
            -d.deductions,
          ].reduce((s, v) => s + Math.round(v * 100), 0) -
            advance) /
          100;
        const handover = {
          receiver: `${receiver.employeeCode} ${receiver.firstName} ${receiver.lastName}`,
          pendingWork: d.pendingWork,
          assets: d.assets,
          access: d.access,
          clearance: d.clearance,
        };
        // Notice served, waived and short, from the relieved separation (if any).
        const separation = await settlementPrefill(tx, companyId, e.id);
        const breakdown = {
          lastPaidSlip: slip.id,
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
        meta = { net, recoverableFromEmployee: net < 0 };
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
          where: { id, employee: { companyId, status: "EXITED" } },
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
          if (!d.approve)
            await tx.advanceDue.updateMany({
              where: { settlementId: id },
              data: { settlementId: null },
            });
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
    { isolationLevel: "Serializable" },
  );
  return Response.json({ ok: true });
});
