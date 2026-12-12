import PDFDocument from 'pdfkit';
import { db } from '@/lib/db';
import { handle, jsonError, requireAuth } from '@/lib/api';
import { writeAudit } from '@/lib/audit';
import { getBillingConfig } from '@/lib/billing-server';
import { getCompanySettings } from '@/lib/attendance';
import { requireModule } from '@/lib/modules';
import { amountInWordsINR } from '@/lib/billing';

const fmt = (n: unknown) =>
  `Rs. ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const GET = handle(async (req) => {
  const { companyId, sub } = await requireAuth(['ADMIN', 'HR']);
  await requireModule(companyId);
  const id = new URL(req.url).searchParams.get('id');
  const invoice = id
    ? await db.supplierInvoice.findFirst({ where: { id, companyId }, include: { contractor: true, company: { select: { name: true } }, reconciliations: true } })
    : null;
  if (!invoice) return jsonError('Invoice not found', 404);
  const [billing, settings] = await Promise.all([getBillingConfig(companyId), getCompanySettings(companyId)]);
  const doc = new PDFDocument({ size: 'A4', margin: 44 });
  const pdf = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const day = (v: Date) => v.toLocaleDateString('en-IN', { timeZone: 'UTC' });
    doc.fontSize(18).text('Contract staff invoice');
    doc.fontSize(10).text(invoice.company.name);
    if (billing.companyGstin) doc.text(`GSTIN ${billing.companyGstin}`);
    if (billing.companyAddress) doc.text(billing.companyAddress);
    doc.moveDown();
    doc.text(`Provider: ${invoice.contractor.name}`);
    doc.text(`Contact: ${invoice.contractor.contactPerson ?? '-'} ${invoice.contractor.phone ?? ''}`);
    doc.text(`Licence: ${invoice.contractor.licenseNo ?? 'Not recorded'}`);
    doc.text(`Invoice ${invoice.number} dated ${day(invoice.date)} | Supply month ${invoice.month.toISOString().slice(0, 7)}`).moveDown();
    const intra = (billing.companyStateCode ?? '27') === '27';
    const half = Number(invoice.gst) / 2;
    const lines: [string, string][] = [['Taxable value', fmt(invoice.taxable)]];
    if (Number(invoice.gst) > 0)
      lines.push(...(intra ? ([['CGST', fmt(half)], ['SGST', fmt(half)]] as [string, string][]) : ([['IGST', fmt(invoice.gst)]] as [string, string][])));
    if (Number(invoice.other) > 0) lines.push(['Other charges', fmt(invoice.other)]);
    lines.push(['Total', fmt(invoice.total)]);
    for (const [label, value] of lines) doc.text(`${label}: ${value}`);
    if (invoice.reconciliations.length) {
      const gross = invoice.reconciliations.reduce((n, r) => n + Number(r.grossPaid), 0);
      const employer = invoice.reconciliations.reduce((n, r) => n + Number(r.employerCost), 0);
      doc.moveDown().text(`Reconciled employee payroll: ${invoice.reconciliations.length} worker(s), gross ${fmt(gross)}, employer cost ${fmt(employer)}`);
    }
    doc.moveDown().text(`Rupees ${amountInWordsINR(Number(invoice.total))}`);
    doc.text(`Status ${invoice.status} | Payment ${invoice.paymentRef ?? 'not recorded'}`);
    doc.text(`Prepared by ${invoice.preparedBy} | Reviewed by ${invoice.reviewedBy ?? 'pending'}`);
    doc.moveDown().text(`Generated ${new Date().toLocaleString('en-IN', { timeZone: settings.timezone })}`);
    doc.end();
  });
  await writeAudit({ companyId, userId: sub, action: 'SUPPLIER_INVOICE_PDF', entity: 'SupplierInvoice', entityId: invoice.id });
  return new Response(new Uint8Array(pdf), {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="contractor-${invoice.number}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  });
});
