/**
 * Invoice PDF — GST tax invoice layout (A4) built with pdfkit.
 * Single-origin, no external assets. Carries what a GST tax invoice needs:
 * both GSTINs, place of supply, taxable value, tax break-up, round-off and
 * the total in words.
 */

import PDFDocument from "pdfkit";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import { amountInWordsINR, clientStateCode, stateCodeFromGstin } from "@/lib/billing";
import { requirePermission } from "@/lib/permissions";

type Ctx = { params: Promise<{ id: string }> };

type NumericValue = number | string | { toString(): string };

const fmtINR = (n: NumericValue) =>
  `Rs. ${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Invoice dates are calendar dates stored at UTC midnight (@db.Date), so
// format in UTC or servers west of UTC would print the previous day.
const d = (x: Date | string | null) => (x ? new Date(x).toLocaleDateString("en-IN", { timeZone: "UTC" }) : "-");

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "invoices.view", "COMPANY");
  const { id } = await ctx.params;

  const invoice = await db.invoice.findUnique({
    where: { id },
    include: { client: true, lines: { orderBy: { id: "asc" } } },
  });
  if (!invoice || invoice.companyId !== session.companyId) return jsonError("Invoice not found", 404);

  const billing = await getBillingConfig(session.companyId);
  const company = await db.company.findUnique({ where: { id: session.companyId }, select: { name: true } });
  // Same rule the invoice was computed with: supplier state vs place of supply.
  const companyState = billing.companyStateCode ?? stateCodeFromGstin(billing.companyGstin);
  const placeOfSupply = clientStateCode(invoice.client);
  const isIntra = Number(invoice.igst) > 0 ? false : Number(invoice.cgst) > 0 ? true : !companyState || !placeOfSupply || companyState === placeOfSupply;

  const doc = new PDFDocument({ size: "A4", margin: 40 });
  const pdf = await new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    drawInvoice(doc, invoice, billing, company?.name || "Nypun HRMS", isIntra, placeOfSupply);
    doc.end();
  });

  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${invoice.number}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
});

type InvoiceShape = {
  number: string;
  date: Date;
  dueDate: Date | null;
  status: string;
  subtotal: number | string | { toString(): string };
  discount: number | string | { toString(): string };
  cgst: number | string | { toString(): string };
  sgst: number | string | { toString(): string };
  igst: number | string | { toString(): string };
  roundOff: number | string | { toString(): string };
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  notes: string | null;
  termsText: string | null;
  client: {
    name: string;
    gstin: string | null;
    addressLine1: string | null;
    addressLine2: string | null;
    city: string | null;
    state: string | null;
    pincode: string | null;
  };
  lines: { description: string; hsnCode: string | null; qty: number | string | { toString(): string }; rate: number | string | { toString(): string }; gstRate: number | string | { toString(): string }; amount: number | string | { toString(): string } }[];
};

function drawInvoice(
  doc: PDFKit.PDFDocument,
  invoice: InvoiceShape,
  billing: { companyGstin?: string; companyStateCode?: string; companyAddress?: string; companyBank?: string; termsText?: string },
  companyName: string,
  isIntra: boolean,
  placeOfSupply: string | null,
) {
  const L = 40;
  const R = 555;

  // Header
  doc.font("Helvetica-Bold").fontSize(16).text("TAX INVOICE", { align: "center" });
  doc.moveDown(0.3);
  doc.font("Helvetica-Bold").fontSize(11).text(companyName, { align: "center" });
  if (billing.companyAddress) doc.font("Helvetica").fontSize(8.5).text(billing.companyAddress, { align: "center" });
  const idLine = [
    billing.companyGstin ? `GSTIN: ${billing.companyGstin}` : null,
    billing.companyStateCode ? `State code: ${billing.companyStateCode}` : null,
  ]
    .filter(Boolean)
    .join("    ");
  if (idLine) doc.text(idLine, { align: "center" });
  doc.moveDown(0.8);
  doc.moveTo(L, doc.y).lineTo(R, doc.y).stroke();
  doc.moveDown(0.6);

  // Meta + bill-to
  const top = doc.y;
  doc.font("Helvetica").fontSize(9);
  doc.text(`Invoice #: ${invoice.number}`, L, top);
  doc.text(`Invoice Date: ${d(invoice.date)}`, L, top + 13);
  doc.text(`Due Date: ${d(invoice.dueDate)}`, L, top + 26);
  doc.text(`Status: ${invoice.status}`, L, top + 39);

  doc.font("Helvetica-Bold").fontSize(9).text("Bill To", 320, top);
  doc.font("Helvetica-Bold").fontSize(10).text(invoice.client.name || "-", 320, top + 12, { width: R - 320 });
  doc.font("Helvetica").fontSize(9);
  let by = doc.y;
  if (invoice.client.gstin) {
    doc.text(`GSTIN: ${invoice.client.gstin}`, 320, by, { width: R - 320 });
    by = doc.y;
  }
  const address = [
    invoice.client.addressLine1,
    invoice.client.addressLine2,
    [invoice.client.city, invoice.client.state, invoice.client.pincode].filter(Boolean).join(", "),
  ]
    .filter(Boolean)
    .join("\n");
  if (address) doc.text(address, 320, by, { width: R - 320 });

  doc.moveDown(1.5);
  let y = Math.max(doc.y, top + 62);

  // Line items
  const cols = [
    { x: L, w: 24, label: "#", align: "left" as const },
    { x: 64, w: 196, label: "Description", align: "left" as const },
    { x: 262, w: 44, label: "HSN/SAC", align: "left" as const },
    { x: 306, w: 44, label: "Qty", align: "right" as const },
    { x: 350, w: 60, label: "Rate", align: "right" as const },
    { x: 410, w: 38, label: "GST%", align: "right" as const },
    { x: 448, w: 107, label: "Amount", align: "right" as const },
  ];
  doc.font("Helvetica-Bold").fontSize(8.5);
  cols.forEach((c) => doc.text(c.label, c.x, y, { width: c.w, align: c.align }));
  y += 12;
  doc.moveTo(L, y).lineTo(R, y).stroke();
  y += 5;
  doc.font("Helvetica").fontSize(8.5);
  invoice.lines.forEach((line, i) => {
    const h = Math.max(doc.heightOfString(line.description || "-", { width: cols[1].w }), 11);
    if (y + h > 720) {
      doc.addPage();
      y = 50;
    }
    doc.text(String(i + 1), cols[0].x, y, { width: cols[0].w });
    doc.text(line.description || "-", cols[1].x, y, { width: cols[1].w });
    doc.text(line.hsnCode || "-", cols[2].x, y, { width: cols[2].w });
    doc.text(String(Number(line.qty)), cols[3].x, y, { width: cols[3].w, align: "right" });
    doc.text(fmtINR(line.rate), cols[4].x, y, { width: cols[4].w, align: "right" });
    doc.text(String(Number(line.gstRate)), cols[5].x, y, { width: cols[5].w, align: "right" });
    doc.text(fmtINR(line.amount), cols[6].x, y, { width: cols[6].w, align: "right" });
    y += h + 4;
  });
  doc.moveTo(L, y).lineTo(R, y).stroke();
  y += 8;

  // Totals
  const lblX = 350;
  const valX = 448;
  const valW = 107;
  const row = (label: string, value: string, bold = false) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 10 : 9);
    doc.text(label, lblX, y, { width: valX - lblX - 6, align: "right" });
    doc.text(value, valX, y, { width: valW, align: "right" });
    y += bold ? 15 : 13;
  };
  row("Subtotal", fmtINR(invoice.subtotal));
  if (Number(invoice.discount) > 0) {
    row("Discount", `- ${fmtINR(invoice.discount)}`);
    row("Taxable Value", fmtINR(Number(invoice.subtotal) - Number(invoice.discount)));
  }
  if (Number(invoice.cgst) > 0) {
    row("CGST", fmtINR(invoice.cgst));
    row("SGST", fmtINR(invoice.sgst));
  }
  if (Number(invoice.igst) > 0) row("IGST", fmtINR(invoice.igst));
  if (Number(invoice.roundOff) !== 0) {
    row("Round Off", `${Number(invoice.roundOff) >= 0 ? "+" : "-"} ${fmtINR(Math.abs(Number(invoice.roundOff)))}`);
  }
  doc.moveTo(lblX, y).lineTo(R, y).stroke();
  y += 4;
  row("Grand Total", fmtINR(invoice.total), true);
  if (Number(invoice.amountPaid) > 0) {
    row("Paid", fmtINR(invoice.amountPaid));
    row("Balance Due", fmtINR(Number(invoice.total) - Number(invoice.amountPaid)));
  }
  y += 4;

  // Amount in words + tax basis note
  doc.font("Helvetica-Bold").fontSize(8.5).text("Amount in words: ", L, y, { continued: true }).font("Helvetica").text(amountInWordsINR(Number(invoice.total)));
  y = doc.y + 3;
  doc.font("Helvetica-Oblique").fontSize(7.5).text(`Place of supply: ${placeOfSupply ? `${invoice.client.state ?? "State"} (${placeOfSupply})` : "not recorded"}. Tax charged on ${isIntra ? "intra-state (CGST + SGST)" : "inter-state (IGST)"} basis.`, L, y);
  y = doc.y + 8;

  if (billing.companyBank) {
    doc.font("Helvetica-Bold").fontSize(8).text("Bank details: ", L, y, { continued: true }).font("Helvetica").text(billing.companyBank, { width: 300 });
    y = doc.y + 6;
  }
  if (invoice.notes) {
    doc.font("Helvetica-Bold").fontSize(8).text("Notes: ", L, y, { continued: true }).font("Helvetica").text(invoice.notes, { width: 320 });
    y = doc.y + 4;
  }
  if (billing.termsText) {
    doc.font("Helvetica-Bold").fontSize(8).text("Terms & Conditions", L, y);
    doc.font("Helvetica").fontSize(7.5).text(billing.termsText, L, doc.y + 2, { width: 320 });
  }

  // Signature block
  doc.font("Helvetica").fontSize(9).text(`For ${companyName}`, 360, Math.max(doc.y + 24, y + 24), { width: 195, align: "right" });
  doc.text("Authorised Signatory", 360, doc.y + 34, { width: 195, align: "right" });
}

export const runtime = "nodejs";
