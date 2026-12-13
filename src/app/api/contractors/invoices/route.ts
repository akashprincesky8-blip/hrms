import { z } from 'zod';
import { db } from '@/lib/db';
import { writeAudit } from '@/lib/audit';
import { ApiError, handle, jsonError, requireAuth } from '@/lib/api';
import { dateOnlySchema, monthSchema } from '@/lib/validation';
import { monthStart, monthEnd, todayISO } from '@/lib/utils';
import { getCompanySettings } from '@/lib/attendance';
import { getBillingConfig } from '@/lib/billing-server';
import { requireModule } from '@/lib/modules';

/**
 * Contractor (supplier) invoices. Employee payroll and supplier invoices are
 * separate ledgers: an invoice may only be approved once the month's employee
 * payroll exists for every worker on the approved roster. No payment is ever
 * sent from here — an administrator records a completed bank payment.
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
    })
    .merge(amounts),
  z.object({ action: z.literal('review'), id: z.string().min(1), approve: z.boolean(), note: z.string().trim().min(3).max(500) }),
  z.object({ action: z.literal('pay'), id: z.string().min(1), reference: z.string().trim().min(3).max(60), paidOn: dateOnlySchema }),
]);
const round = (v: number) => Math.round(v * 100) / 100;

export const GET = handle(async (req) => {
  const { companyId, role, sub } = await requireAuth(['ADMIN', 'HR']);
  await requireModule(companyId);
  const params = new URL(req.url).searchParams;
  const month = params.get('month') ?? '';
  const contractorId = params.get('id');
  if (!monthSchema.safeParse(month).success) return jsonError('Select a month');
  const start = monthStart(month);
  const [invoices, roster] = await Promise.all([
    db.supplierInvoice.findMany({ where: { companyId, ...(contractorId ? { contractorId } : {}) }, orderBy: { createdAt: 'desc' } }),
    db.contractorWorker.findMany({
      where: { date: start, isActive: true, contractor: { companyId }, ...(contractorId ? { contractorId } : {}) },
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
  const reconciliations = await db.invoiceReconciliation.findMany({
    where: { invoice: { companyId }, invoiceId: { in: invoices.map((i) => i.id) } },
    select: { invoiceId: true, employeeId: true, grossPaid: true, employerCost: true },
  });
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
  const { companyId, sub, role } = await requireAuth(['ADMIN', 'HR']);
  await requireModule(companyId);
  const billing = await getBillingConfig(companyId);
  const settings = await getCompanySettings(companyId);
  await db.$transaction(
    async (tx) => {
      let id: string;
      if (d.action === 'create') {
        const contractor = await tx.contractor.findFirst({ where: { id: d.contractorId, companyId, isActive: true } });
        if (!contractor) throw new ApiError(404, 'Select an active contractor of this company');
        const month = monthStart(d.month);
        const day = new Date(d.date);
        if (day < month || day > monthEnd(d.month)) throw new ApiError(400, 'Invoice date must fall in its supply month');
        if (d.gst > 0) {
          const intra = (billing.companyStateCode ?? '') === '27';
          if (!intra || !billing.companyGstin || !contractor.licenseNo)
            throw new ApiError(409, 'GST requires an intra-state GSTIN, recorded contractor licence and a verified place of supply. Use 0 for an unregistered provider.');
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
      await writeAudit({ companyId, userId: sub, entity: 'SupplierInvoice', entityId: id, action: `SUPPLIER_INVOICE_${d.action.toUpperCase()}` }, tx);
    },
    { isolationLevel: 'Serializable' },
  );
  return Response.json({ ok: true });
});
