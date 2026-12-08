import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import {
  envelope,
  ledgerXml,
  voucherXml,
  isTallyVersion,
  type TallyVersion,
} from "@/lib/tally-xml";

// Export caps — oversized requests fail loudly instead of truncating silently.
const MAX_ROWS = 500;
const MAX_INVOICE_LINES = 100;
const MAX_VOUCHER_DAYS = 92;
const MAX_XML_BYTES = 5 * 1024 * 1024;

/**
 * GET /api/tally/export?type=masters|vouchers&version=prime2.1[&from&to]
 *
 * masters  → one LEDGER per active client (Sundry Debtors/Creditors)
 * vouchers → one Sales VOUCHER per issued invoice in the date range
 *
 * The response is a complete Import Data envelope: it can be saved and
 * imported from Tally's Import Data screen, or POSTed to the HTTP server
 * via /api/tally/sync.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const url = new URL(req.url);
  const type = url.searchParams.get("type") || "masters";
  const versionParam = url.searchParams.get("version");
  if (!isTallyVersion(versionParam)) {
    return jsonError("Unsupported Tally version. Use: erp9, prime2.0, prime2.1");
  }
  const version = versionParam as TallyVersion;

  const billing = await getBillingConfig(session.companyId);

  let xml: string;
  let count: number;

  if (type === "masters") {
    const clients = await db.client.findMany({
      where: { companyId: session.companyId, isActive: true },
      orderBy: { code: "asc" },
      take: MAX_ROWS + 1,
    });
    if (clients.length > MAX_ROWS) {
      return jsonError(`Tally master export is limited to ${MAX_ROWS} rows`, 413);
    }
    const messages = clients.map((c) => ledgerXml(c, { version }));
    xml = envelope(messages, { reportName: "All Masters", version });
    count = clients.length;
  } else if (type === "vouchers") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!from || !to) return jsonError("Voucher exports require both from and to dates (YYYY-MM-DD)");
    const dateRx = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRx.test(from) || !dateRx.test(to)) return jsonError("Dates must be YYYY-MM-DD");
    const fromDay = new Date(`${from}T00:00:00.000Z`);
    const toDay = new Date(`${to}T00:00:00.000Z`);
    if (Number.isNaN(fromDay.getTime()) || Number.isNaN(toDay.getTime())) return jsonError("Invalid dates");
    if (toDay < fromDay) return jsonError("The to date must be on or after the from date");
    const days = (toDay.getTime() - fromDay.getTime()) / 86_400_000 + 1;
    if (days > MAX_VOUCHER_DAYS) {
      return jsonError(`Voucher exports are limited to ${MAX_VOUCHER_DAYS} days per request`);
    }

    const invoices = await db.invoice.findMany({
      where: {
        companyId: session.companyId,
        date: { gte: fromDay, lt: new Date(toDay.getTime() + 86_400_000) },
        status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] },
      },
      include: {
        client: { select: { code: true, name: true } },
        lines: { orderBy: { id: "asc" } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      take: MAX_ROWS + 1,
    });
    if (invoices.length > MAX_ROWS) {
      return jsonError(`Tally voucher export is limited to ${MAX_ROWS} invoices per request`, 413);
    }
    if (invoices.some((inv) => inv.lines.length > MAX_INVOICE_LINES)) {
      return jsonError(`Tally voucher export allows at most ${MAX_INVOICE_LINES} lines per invoice`, 413);
    }
    const messages = invoices.map((inv) =>
      voucherXml(
        {
          number: inv.number,
          date: inv.date,
          notes: inv.notes,
          subtotal: inv.subtotal,
          discount: inv.discount,
          cgst: inv.cgst,
          sgst: inv.sgst,
          igst: inv.igst,
          roundOff: inv.roundOff,
          total: inv.total,
          client: inv.client,
          lines: inv.lines.map((l) => ({ description: l.description, qty: l.qty, rate: l.rate, amount: l.amount })),
        },
        {
          salesLedger: billing.salesLedger!,
          cgstLedger: billing.cgstLedger!,
          sgstLedger: billing.sgstLedger!,
          igstLedger: billing.igstLedger!,
          roundOffLedger: billing.roundOffLedger!,
        },
        { version },
      ),
    );
    xml = envelope(messages, { reportName: "Vouchers", version });
    count = invoices.length;
  } else {
    return jsonError("Invalid type. Use: masters, vouchers");
  }

  if (Buffer.byteLength(xml, "utf8") > MAX_XML_BYTES) {
    return jsonError("Tally export exceeds the 5 MB XML limit; split it into smaller date ranges", 413);
  }

  await db.tallySyncLog.create({
    data: {
      companyId: session.companyId,
      endpoint: billing.tallyEndpoint || "file-download",
      version,
      kind: type === "masters" ? "EXPORT_MASTERS" : "EXPORT_VOUCHERS",
      status: "SUCCESS",
      voucherCount: count,
      message: `Exported ${count} ${type === "masters" ? "ledgers" : "vouchers"} for manual import`,
      initiatedById: session.sub,
    },
  });

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="nupur-tally-${type}-${new Date().toISOString().slice(0, 10)}.xml"`,
      "Cache-Control": "no-store",
    },
  });
});

export const runtime = "nodejs";
