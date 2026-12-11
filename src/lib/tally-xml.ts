/**
 * Tally XML builders — Import Data envelopes that can be dropped into
 * Tally Prime's Import Data screen or POSTed to its XML/HTTP server
 * (usually http://localhost:9000). Shaped after the formats used by the
 * public Tally XML connectors; only the parts populated from NupurHRMS's
 * own tables are emitted.
 *
 * Supported targets: Tally.ERP 9 (UDF namespace) and Tally Prime 2.0/2.1
 * (TALLY namespace). Dates are YYYYMMDD; amounts are plain 2-decimal
 * strings; every dynamic value is XML-escaped.
 */

export type TallyVersion = "erp9" | "prime2.0" | "prime2.1";

/** Anything Number() accepts: plain numbers, strings, Prisma Decimal objects. */
export type Numeric = number | string | { toString(): string };

export const TALLY_VERSIONS: Record<TallyVersion, { name: string; namespace: string }> = {
  erp9: { name: "Tally.ERP 9", namespace: "UDF" },
  "prime2.0": { name: "Tally Prime 2.0", namespace: "TALLY" },
  "prime2.1": { name: "Tally Prime 2.1", namespace: "TALLY" },
};

export function isTallyVersion(value: string | null | undefined): value is TallyVersion {
  return !!value && value in TALLY_VERSIONS;
}

export function xmlEscape(value: string | number | null | undefined): string {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Tally dates are YYYYMMDD — not ISO, not hyphenated. UTC getters keep the
 *  calendar date stable regardless of the server's local timezone (invoice
 *  dates are stored at UTC midnight). */
export function tallyDate(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Wrap TALLYMESSAGE fragments in the full Import Data envelope. A bare
 * TALLYMESSAGE is an export fragment and is silently ignored by Import Data,
 * so the envelope is mandatory for both file import and HTTP sync.
 */
export function envelope(messages: string[], opts: { reportName?: string; version?: TallyVersion } = {}): string {
  const { reportName = "All Masters" } = opts;
  const ns = TALLY_VERSIONS[opts.version ?? "prime2.1"].namespace;
  const body = Array.isArray(messages) ? messages.join("\n") : String(messages || "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${xmlEscape(reportName)}</REPORTNAME>
        <STATICVARIABLES>
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
        <TALLYMESSAGE xmlns:UDF="Tally UDFFormat" xmlns="${xmlEscape(ns)}">
${body}
        </TALLYMESSAGE>
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/** Client master → Tally LEDGER (Sundry Debtors / Sundry Creditors). */
export function ledgerXml(
  client: {
    code: string;
    type: string;
    name?: string;
    gstin?: string | null;
    pan?: string | null;
    addressLine1?: string | null;
    addressLine2?: string | null;
    city?: string | null;
    state?: string | null;
    pincode?: string | null;
    country?: string | null;
  },
  opts: { version?: TallyVersion } = {},
): string {
  void opts; // envelope dialect is currently identical; retained for versioned extensions.
  const parent = String(client.type).toUpperCase() === "VENDOR" ? "Sundry Creditors" : "Sundry Debtors";
  const address = [client.addressLine1, client.addressLine2, client.city, client.state, client.pincode]
    .filter(Boolean)
    .map((v) => xmlEscape(v))
    .join(", ");
  const stateXml = client.state ? `\n        <STATE>${xmlEscape(client.state)}</STATE>` : "";
  const pinXml = client.pincode ? `\n        <PINCODE>${xmlEscape(client.pincode)}</PINCODE>` : "";
  const gstinXml = client.gstin ? `\n        <GSTIN>${xmlEscape(client.gstin)}</GSTIN>` : "";
  const panXml = client.pan ? `\n        <PANNUMBER>${xmlEscape(client.pan)}</PANNUMBER>` : "";
  return `      <LEDGER>
        <NAME>${xmlEscape(client.code)}</NAME>
        <PARENT>${xmlEscape(parent)}</PARENT>${address ? `\n        <ADDRESS>${address}</ADDRESS>` : ""}
        <COUNTRY>${xmlEscape(client.country || "India")}</COUNTRY>${stateXml}${pinXml}${gstinXml}${panXml}
      </LEDGER>`;
}

function ledgerEntry(name: string, isDebit: boolean, amount: number): string {
  return `        <LEDGERENTRIES.LIST>
          <LEDGERNAME>${xmlEscape(name)}</LEDGERNAME>
          <ISDEBIT>${isDebit ? "Yes" : "No"}</ISDEBIT>
          <AMOUNT>${Number(amount || 0).toFixed(2)}</AMOUNT>
        </LEDGERENTRIES.LIST>`;
}

export interface TallyVoucherInvoice {
  number: string;
  date: Date | string;
  notes?: string | null;
  subtotal: Numeric;
  discount: Numeric;
  cgst: Numeric;
  sgst: Numeric;
  igst: Numeric;
  roundOff: Numeric;
  total: Numeric;
  client: { code: string; name?: string } | null;
  lines: { description: string; qty: Numeric; rate: Numeric; amount: Numeric }[];
}

export interface TallyLedgerNames {
  salesLedger: string;
  cgstLedger: string;
  sgstLedger: string;
  igstLedger: string;
  roundOffLedger: string;
}

/**
 * Sales voucher for one invoice. Inventory lines carry the taxable
 * (net-of-discount) value; the party ledger is debited the rounded gross
 * total; Sales + CGST/SGST/IGST + Round Off are credited the balancing
 * amounts. Without the balancing credits the voucher is unbalanced and
 * Tally rejects or misstates the GST ledgers.
 */
export function voucherXml(invoice: TallyVoucherInvoice, ledgers: TallyLedgerNames, opts: { version?: TallyVersion } = {}): string {
  void opts;
  const subtotal = Number(invoice.subtotal || 0);
  const discount = Number(invoice.discount || 0);
  const taxable = subtotal - discount;
  const factor = subtotal > 0 ? taxable / subtotal : 1;

  const lines = invoice.lines
    .map(
      (line) => `        <ALLINVENTORYENTRIES.LIST>
          <STOCKITEMNAME>${xmlEscape(line.description)}</STOCKITEMNAME>
          <ISDEBIT>No</ISDEBIT>
          <RATE>${Number(line.rate || 0).toFixed(2)}</RATE>
          <ACTUALQTY>${Number(line.qty || 0)}</ACTUALQTY>
          <BILLEDQTY>${Number(line.qty || 0)}</BILLEDQTY>
          <AMOUNT>${(Number(line.amount || 0) * factor).toFixed(2)}</AMOUNT>
        </ALLINVENTORYENTRIES.LIST>`,
    )
    .join("\n");

  const cgst = Number(invoice.cgst || 0);
  const sgst = Number(invoice.sgst || 0);
  const igst = Number(invoice.igst || 0);
  const roundOff = Number(invoice.roundOff || 0);

  const entries = [
    ledgerEntry(invoice.client?.code || "", true, Number(invoice.total)),
    ledgerEntry(ledgers.salesLedger, false, taxable),
    cgst > 0 ? ledgerEntry(ledgers.cgstLedger, false, cgst) : "",
    sgst > 0 ? ledgerEntry(ledgers.sgstLedger, false, sgst) : "",
    igst > 0 ? ledgerEntry(ledgers.igstLedger, false, igst) : "",
    // Positive round-off is a credit; negative round-off is a debit. The
    // amount stays positive and ISDEBIT carries the direction.
    roundOff !== 0 ? ledgerEntry(ledgers.roundOffLedger, roundOff < 0, Math.abs(roundOff)) : "",
  ]
    .filter(Boolean)
    .join("\n");

  return `      <VOUCHER>
        <DATE>${tallyDate(invoice.date)}</DATE>
        <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${xmlEscape(invoice.number)}</VOUCHERNUMBER>
        <PARTYLEDGERNAME>${xmlEscape(invoice.client?.code || "")}</PARTYLEDGERNAME>
        <NARRATION>${xmlEscape(invoice.notes || "")}</NARRATION>
${lines}
${entries}
      </VOUCHER>`;
}

/** Tally responses can be HTTP 200 yet still report import errors. */
export function tallyReplyHasErrors(reply: string): boolean {
  if (/<LINEERROR(?:\s[^>]*)?>\s*[^<\s][\s\S]*?<\/LINEERROR\s*>/i.test(reply)) return true;
  if (/<ERRORS(?:\s[^>]*)?>\s*0*[1-9]\d*\s*<\/ERRORS\s*>/i.test(reply)) return true;
  return false;
}

/** A successful HTTP response is insufficient; require a complete import count. */
export function tallyReplyConfirmsImport(reply: string, expected: number): boolean {
  const count = (tag: string): number | null => {
    const match = reply.match(new RegExp(`<${tag}\\s*>\\s*(\\d+)\\s*</${tag}\\s*>`, "i"));
    return match ? Number(match[1]) : null;
  };
  const created = count("CREATED");
  const altered = count("ALTERED");
  const errors = count("ERRORS");
  const ignored = count("IGNORED");
  return created !== null && altered !== null && errors === 0 && (ignored === null || ignored === 0)
    && created + altered === expected && !tallyReplyHasErrors(reply);
}
