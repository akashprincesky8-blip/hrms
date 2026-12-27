import { z } from 'zod';
import { db } from '@/lib/db';
import { writeAudit } from '@/lib/audit';
import { ApiError, handle, jsonError, requireAuth } from '@/lib/api';
import { dateOnlySchema, monthSchema } from '@/lib/validation';
import { monthStart, todayISO } from '@/lib/utils';
import { getCompanySettings } from '@/lib/attendance';
import { getBillingConfig } from '@/lib/billing-server';
import { requireModule } from '@/lib/modules';
import { requirePermission } from '@/lib/permissions';
import { assertCompanyWide, scopedEmployeeWhere } from '@/lib/plant-scope';
import { withTxRetry } from '@/lib/tx-retry';
import { companyGstState, supplierGstProblem, supplierInvoiceDateProblem } from '@/lib/contractor-invoice';

/**
 * Contractor (supplier) invoices. Employee payroll and supplier invoices are
 * separate ledgers: an invoice may only be approved once the month's employee
 * payroll exists for every worker on the approved roster. No payment is ever
 * sent from here — an administrator records a completed bank payment.
 *
 * Access: contractors.manage (default ADMIN and HR). Reviews and payments act
 * on every worker of the provider, so a user limited to some plants cannot
 * make them; the roster shown is narrowed to the caller's plants.
 *
 * One approved invoice per provider and month: a second one is approved only
 * when the reviewer marks it supplementary (arrears, a missed worker), so a
 * duplicate bill cannot be paid twice by accident.
 */
const amounts = z.object({
  taxable: z.number().nonnegative().max(99999999).multipleOf(0.01),
  gst: z.number().nonnegative().max(99999999).multipleOf(0.01),
});
const action = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      contractorId: z.string().min(1),
      month: monthSchema,
      number: z.string().trim().min(1).max(60),
      date: dateOnlySchema,
      other: z.number().nonnegative().max(99999999).multipleOf(0.01).default(0),
      /** The provider's GSTIN on this invoice; else the provider's GST licence is used. */
      supplierGstin: z.string().trim().max(15).optional(),
    })
    .merge(amounts),
  z.object({ action: z.literal('review'), id: z.string().min(1), approve: z.boolean(), note: z.string().trim().min(3).max(500), supplementary: z.boolean().optional() }),
  z.object({ action: z.literal('pay'), id: z.string().min(1), reference: z.string().trim().min(3).max(60), paidOn: dateOnlySchema }),
]);
const round = (v: number) => Math.round(v * 100) / 100;

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, 'contractors.manage', 'PLANT');
  const { companyId, role, sub } = session;
  await requireModule(companyId);
  const employees = await scopedEmployeeWhere(session, scope);
  const limited = Object.keys(employees).length > 0;
  const params = new URL(req.url).searchParams;
  const month = params.get('month') ?? '';
  const contractorId = params.get('id');
  if (!monthSchema.safeParse(month).success) return jsonError('Select a month');
  const start = monthStart(month);
  const [invoices, roster] = await Promise.all([
    db.supplierInvoice.findMany({ where: { companyId, ...(contractorId ? { contractorId } : {}) }, orderBy: { createdAt: 'desc' } }),
    db.contractorWorker.findMany({
      where: { date: start, isActive: true, contractor: { companyId }, ...(contractorId ? { contractorId } : {}), ...(limited ? { employee: { AND: [employees] } } : {}) },
      select: {
        id: true,
        name: true,
        contractorId: true,
        employee: {
          select: { employeeCode: true, status: true, payslips: { where: { payrollRun: { companyId, month } }, select: { grossEarnings: true } } },
        },
      },
    }),
  ]);
  const allReconciliations = await db.invoiceReconciliation.findMany({
    where: { invoice: { companyId }, invoiceId: { in: invoices.map((i) => i.id) } },
    select: { invoiceId: true, employeeId: true, grossPaid: true, employerCost: true },
  });
  // Per-employee pay of other plants stays hidden from a plant-limited user.
  const visible = limited
    ? new Set((await db.employee.findMany({ where: { companyId, AND: [employees], id: { in: [...new Set(allReconciliations.map((r) => r.employeeId))] } }, select: { id: true } })).map((e) => e.id))
    : null;
  const reconciliations = visible ? allReconciliations.filter((r) => visible.has(r.employeeId)) : allReconciliations;
  return Response.json({
    invoices: invoices.map((i) => ({ ...i, reconciled: reconciliations.filter((r) => r.invoiceId === i.id) })),
    rows: roster.map((r) => ({ ...r, paid: !!r.employee?.payslips.length })),
    admin: role === 'ADMIN',
    sub,
  });
});

export const POST = handle(async (req) => {
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError('Check the provider, invoice number, tax split, dates and amounts');
  const d = parsed.data;
  const session = await requireAuth();
  await requirePermission(session, 'contractors.manage', 'PLANT');
  const { companyId, sub, role } = session;
  await requireModule(companyId);
  if (d.action !== 'create') await assertCompanyWide(session, 'Reviewing or paying a provider invoice');
  // Paying out is finance.pay (administrators by default), as the UI already assumes.
  if (d.action === 'pay') await requirePermission(session, 'finance.pay', 'COMPANY');
  const billing = await getBillingConfig(companyId);
  const settings = await getCompanySettings(companyId);
  await withTxRetry(() => db.$transaction(
    async (tx) => {
      const meta: Record<string, unknown> = {};
      let id: string;
      if (d.action === 'create') {
        const contractor = await tx.contractor.findFirst({ where: { id: d.contractorId, companyId, isActive: true } });
        if (!contractor) throw new ApiError(404, 'Select an active contractor of this company');
        const month = monthStart(d.month);
        const day = new Date(d.date);
        // Invoices for a month are often dated after it ends (SUPPLIER_INVOICE_GRACE_DAYS).
        const dateProblem = supplierInvoiceDateProblem(d.month, d.date);
        if (dateProblem) throw new ApiError(400, dateProblem);
        if (d.date > todayISO(new Date(), settings.timezone)) throw new ApiError(400, 'The invoice date cannot be after today');
        if (d.gst > 0) {
          const [plants, gstLicence] = await Promise.all([
            tx.location.findMany({ where: { companyId, isActive: true }, select: { state: true } }),
            tx.contractorLicence.findFirst({ where: { companyId, contractorId: contractor.id, kind: 'GST' }, orderBy: [{ verifiedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }], select: { number: true } }),
          ]);
          const supplierGstin = (d.supplierGstin || gstLicence?.number || '').trim().toUpperCase();
          const companyState = companyGstState(billing, plants.map((p) => p.state));
          const problem = supplierGstProblem({ gst: d.gst, companyState, companyGstin: billing.companyGstin, supplierGstin, licenseNo: contractor.licenseNo });
          if (problem) throw new ApiError(409, problem);
          meta.supplierGstin = supplierGstin;
          meta.placeOfSupply = companyState;
        }
        const total = round(d.taxable + d.gst + d.other);
        if (!(total > 0)) throw new ApiError(400, 'Invoice total must be positive');
        if (await tx.supplierInvoice.count({ where: { companyId, contractorId: contractor.id, month, number: d.number } }))
          throw new ApiError(409, 'This provider invoice number is already recorded for the month');
        id = (
          await tx.supplierInvoice.create({
            data: { companyId, contractorId: contractor.id, month, number: d.number, date: day, taxable: d.taxable, gst: d.gst, other: d.other, total, preparedBy: sub },
          })
        ).id;
      } else {
        id = d.id;
        const invoice = await tx.supplierInvoice.findFirst({ where: { id, companyId } });
        if (!invoice) throw new ApiError(404, 'Invoice not found');
        if (d.action === 'review') {
          if (invoice.status !== 'PENDING') throw new ApiError(409, 'Invoice already reviewed');
          if (invoice.preparedBy === sub || role !== 'ADMIN') throw new ApiError(403, 'An independent administrator must review the invoice');
          if (d.approve) {
            const month = invoice.month.toISOString().slice(0, 7);
            const approved = await tx.supplierInvoice.findFirst({
              where: { companyId, contractorId: invoice.contractorId, month: invoice.month, status: { in: ['APPROVED', 'PAID'] }, NOT: { id } },
              select: { number: true },
            });
            if (approved && !d.supplementary)
              throw new ApiError(409, `Invoice ${approved.number} is already approved for this provider and month. Approve this one only as a supplementary invoice, with the reason in the note.`);
            if (approved) meta.supplementaryTo = approved.number;
            const slips = await tx.payslip.findMany({
              where: { payrollRun: { companyId, month } },
              select: { id: true, employeeId: true, grossEarnings: true, componentsJson: true },
            });
            const paid = new Map(slips.map((s) => [s.employeeId, s]));
            const roster = await tx.contractorWorker.findMany({
              where: { contractorId: invoice.contractorId, date: monthStart(month), isActive: true },
              select: { id: true, employeeId: true },
            });
            if (!roster.length || roster.some((r) => !r.employeeId || !paid.has(r.employeeId)))
              throw new ApiError(409, 'Employee payroll does not cover the approved roster for this month');
            // Reconcile each worker to the exact payslip so a later correction,
            // duplicate invoice or changed roster cannot silently alter supplier pay.
            await tx.invoiceReconciliation.deleteMany({ where: { invoiceId: id } });
            for (const worker of roster) {
              const slip = paid.get(worker.employeeId!)!;
              const cost = (slip.componentsJson as { cost?: { employerCost?: number } } | null)?.cost?.employerCost ?? 0;
              await tx.invoiceReconciliation.create({
                data: {
                  invoiceId: id,
                  workerId: worker.id,
                  payslipId: slip.id,
                  employeeId: worker.employeeId!,
                  month: invoice.month,
                  grossPaid: slip.grossEarnings,
                  employerCost: cost,
                },
              });
            }
          }
          await tx.supplierInvoice.update({ where: { id }, data: { status: d.approve ? 'APPROVED' : 'REJECTED', reviewedBy: sub, reviewedAt: new Date(), note: d.note } });
        } else {
          if (invoice.status !== 'APPROVED' || invoice.paidAt) throw new ApiError(409, 'Only an approved unpaid invoice can be recorded as paid');
          if (d.paidOn < invoice.date.toISOString().slice(0, 10)) throw new ApiError(400, 'Payment cannot precede the invoice');
          if (d.paidOn > todayISO(new Date(), settings.timezone)) throw new ApiError(400, 'Record only completed payments');
          if (await tx.supplierInvoice.count({ where: { companyId, paymentRef: d.reference, NOT: { id } } }))
            throw new ApiError(409, 'Payment reference already used');
          await tx.supplierInvoice.update({ where: { id }, data: { status: 'PAID', paidAt: new Date(), paidOn: new Date(d.paidOn), paymentRef: d.reference } });
        }
      }
      await writeAudit({ companyId, userId: sub, entity: 'SupplierInvoice', entityId: id, action: `SUPPLIER_INVOICE_${d.action.toUpperCase()}`, ...(Object.keys(meta).length ? { meta } : {}) }, tx);
    },
    { isolationLevel: 'Serializable' },
  ));
  return Response.json({ ok: true });
});
