/**
 * Tally XML builders — Import Data envelopes that can be dropped into
 * Tally Prime's Import Data screen or POSTed to its XML/HTTP server
 * (usually http://localhost:9000). Shaped after the formats used by the
 * public Tally XML connectors; only the parts populated from Nypun HRMS's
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
    // XML 1.0 forbids most control characters even when escaped; one pasted
    // into a note would make Tally reject the whole import.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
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
 * TallyPrime's Educational (unlicensed) mode only accepts vouchers dated the
 * 1st, 2nd or 31st of a month — any other date is rejected with "Voucher date
 * is missing". Verified against TallyPrime EDU: 1, 2 and 31 import; 3 and the
 * 30th of a 30-day month are rejected.
 */
export function isTallyEducationDay(day: number, daysInMonth: number): boolean {
  return day === 1 || day === 2 || (day === 31 && daysInMonth === 31);
}

/**
 * Map a voucher date onto the nearest date Educational mode accepts within the
 * same month (ties go to the earlier date). Returns the original date when it
 * is already allowed. The calendar month never changes, so monthly totals in
 * Tally stay in the right period.
 */
export function tallyEducationDate(value: Date | string): { date: Date; shifted: boolean } {
  const d = value instanceof Date ? value : new Date(value);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  if (isTallyEducationDay(day, daysInMonth)) return { date: new Date(Date.UTC(y, m, day)), shifted: false };
  const allowed = daysInMonth === 31 ? [1, 2, 31] : [1, 2];
  let best = allowed[0];
  for (const candidate of allowed) {
    if (Math.abs(candidate - day) < Math.abs(best - day)) best = candidate;
  }
  return { date: new Date(Date.UTC(y, m, best)), shifted: true };
}

export interface EnvelopeOptions {
  reportName?: string;
  version?: TallyVersion;
  /** Target company when several are open in Tally (SVCURRENTCOMPANY). */
  company?: string;
}

/**
 * Wrap TALLYMESSAGE fragments in the full Import Data envelope. A bare
 * TALLYMESSAGE is an export fragment and is silently ignored by Import Data,
 * so the envelope is mandatory for both file import and HTTP sync.
 */
export function envelope(messages: string[], opts: EnvelopeOptions = {}): string {
  const { reportName = "All Masters" } = opts;
  const ns = TALLY_VERSIONS[opts.version ?? "prime2.1"].namespace;
  const body = Array.isArray(messages) ? messages.join("\n") : String(messages || "");
  const company = opts.company?.trim() ? `\n          <SVCURRENTCOMPANY>${xmlEscape(opts.company.trim())}</SVCURRENTCOMPANY>` : "";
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
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${company}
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
  // Tally's own ledger field names: ADDRESS.LIST, LEDSTATENAME, PARTYGSTIN,
  // INCOMETAXNUMBER (PAN). Unknown tags are silently ignored by Tally.
  const addressLines = [client.addressLine1, client.addressLine2, [client.city, client.pincode].filter(Boolean).join(" ")]
    .filter(Boolean)
    .map((line) => `\n          <ADDRESS>${xmlEscape(line)}</ADDRESS>`)
    .join("");
  const addressXml = addressLines ? `\n        <ADDRESS.LIST TYPE="String">${addressLines}\n        </ADDRESS.LIST>` : "";
  const stateXml = client.state ? `\n        <LEDSTATENAME>${xmlEscape(client.state)}</LEDSTATENAME>` : "";
  const pinXml = client.pincode ? `\n        <PINCODE>${xmlEscape(client.pincode)}</PINCODE>` : "";
  const gstinXml = client.gstin
    ? `\n        <GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE>\n        <PARTYGSTIN>${xmlEscape(client.gstin)}</PARTYGSTIN>`
    : `\n        <GSTREGISTRATIONTYPE>Unregistered/Consumer</GSTREGISTRATIONTYPE>`;
  const panXml = client.pan ? `\n        <INCOMETAXNUMBER>${xmlEscape(client.pan)}</INCOMETAXNUMBER>` : "";
  return `      <LEDGER>
        <NAME>${xmlEscape(client.code)}</NAME>
        <PARENT>${xmlEscape(parent)}</PARENT>${addressXml}
        <COUNTRYNAME>${xmlEscape(client.country || "India")}</COUNTRYNAME>${stateXml}${pinXml}${gstinXml}${panXml}
      </LEDGER>`;
}

export interface TallyLedgerNames {
  salesLedger: string;
  cgstLedger: string;
  sgstLedger: string;
  igstLedger: string;
  roundOffLedger: string;
}

/**
 * The accounting ledgers every pushed Sales voucher posts to. A new Tally
 * company has none of them, so the voucher import fails with "Ledger 'Sales'
 * does not exist!" until they are created (under the standard groups).
 */
export function accountLedgerDefinitions(ledgers: TallyLedgerNames): { name: string; parent: string; dutyHead?: string }[] {
  return [
    { name: ledgers.salesLedger, parent: "Sales Accounts" },
    { name: ledgers.cgstLedger, parent: "Duties & Taxes", dutyHead: "Central Tax" },
    { name: ledgers.sgstLedger, parent: "Duties & Taxes", dutyHead: "State Tax" },
    { name: ledgers.igstLedger, parent: "Duties & Taxes", dutyHead: "Integrated Tax" },
    { name: ledgers.roundOffLedger, parent: "Indirect Expenses" },
  ];
}

export function accountLedgerXml(def: { name: string; parent: string; dutyHead?: string }): string {
  const gst = def.dutyHead
    ? `\n        <TAXTYPE>GST</TAXTYPE>\n        <GSTDUTYHEAD>${xmlEscape(def.dutyHead)}</GSTDUTYHEAD>`
    : "";
  return `      <LEDGER>
        <NAME>${xmlEscape(def.name)}</NAME>
        <PARENT>${xmlEscape(def.parent)}</PARENT>${gst}
      </LEDGER>`;
}

/**
 * One accounting-ledger line. Tally's convention: debits are negative with
 * ISDEEMEDPOSITIVE=Yes, credits positive with ISDEEMEDPOSITIVE=No. (An
 * ISDEBIT tag is not a Tally field and is ignored, leaving the voucher
 * unbalanced.)
 */
export function ledgerEntry(name: string, isDebit: boolean, amount: number, isParty = false): string {
  const value = Math.abs(Number(amount || 0));
  return `        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${xmlEscape(name)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>${isParty ? "\n          <ISPARTYLEDGER>Yes</ISPARTYLEDGER>" : ""}
          <AMOUNT>${(isDebit ? -value : value).toFixed(2)}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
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

export interface VoucherOptions {
  version?: TallyVersion;
  /** TallyPrime Educational mode: move the date onto the 1st/2nd/31st. */
  educationMode?: boolean;
}

function fmtDisplayDate(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${d.getUTCFullYear()}`;
}

/**
 * Sales voucher for one invoice, posted as an accounting voucher so it imports
 * into any Tally company without stock items: the party ledger is debited the
 * rounded gross total; Sales (taxable value, net of discount) + CGST/SGST/IGST
 * + Round Off are credited the balancing amounts, so the voucher balances to
 * the paisa. The invoice number travels in VOUCHERNUMBER and REFERENCE (Tally
 * renumbers vouchers whose type uses automatic numbering) and the line items
 * are summarised in the narration.
 */
export function voucherXml(invoice: TallyVoucherInvoice, ledgers: TallyLedgerNames, opts: VoucherOptions = {}): string {
  const subtotal = Number(invoice.subtotal || 0);
  const discount = Number(invoice.discount || 0);
  const taxable = subtotal - discount;

  const original = invoice.date instanceof Date ? invoice.date : new Date(invoice.date);
  const mapped = opts.educationMode ? tallyEducationDate(original) : { date: original, shifted: false };
  const date = tallyDate(mapped.date);

  const cgst = Number(invoice.cgst || 0);
  const sgst = Number(invoice.sgst || 0);
  const igst = Number(invoice.igst || 0);
  const roundOff = Number(invoice.roundOff || 0);

  const entries = [
    ledgerEntry(invoice.client?.code || "", true, Number(invoice.total), true),
    ledgerEntry(ledgers.salesLedger, false, taxable),
    cgst > 0 ? ledgerEntry(ledgers.cgstLedger, false, cgst) : "",
    sgst > 0 ? ledgerEntry(ledgers.sgstLedger, false, sgst) : "",
    igst > 0 ? ledgerEntry(ledgers.igstLedger, false, igst) : "",
    // Positive round-off is a credit; negative round-off is a debit.
    roundOff !== 0 ? ledgerEntry(ledgers.roundOffLedger, roundOff < 0, roundOff) : "",
  ]
    .filter(Boolean)
    .join("\n");

  const lineSummary = invoice.lines
    .map((l) => `${l.description} (${Number(l.qty || 0)} x ${Number(l.rate || 0).toFixed(2)})`)
    .join("; ");
  const narration = [
    `Invoice ${invoice.number}`,
    mapped.shifted ? `invoice date ${fmtDisplayDate(original)} (posted on ${fmtDisplayDate(mapped.date)} for Tally Educational mode)` : "",
    invoice.notes || "",
    lineSummary,
  ]
    .filter(Boolean)
    .join(" | ")
    .slice(0, 2000);

  return `      <VOUCHER VCHTYPE="Sales" ACTION="Create" OBJVIEW="Accounting Voucher View">
        <DATE>${date}</DATE>
        <EFFECTIVEDATE>${date}</EFFECTIVEDATE>
        <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${xmlEscape(invoice.number)}</VOUCHERNUMBER>
        <REFERENCE>${xmlEscape(invoice.number)}</REFERENCE>
        <PARTYLEDGERNAME>${xmlEscape(invoice.client?.code || "")}</PARTYLEDGERNAME>
        <PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>
        <NARRATION>${xmlEscape(narration)}</NARRATION>
${entries}
      </VOUCHER>`;
}

/** Read-only request: list the ledger names of the target company. */
export function ledgerListRequest(company?: string): string {
  const companyXml = company?.trim() ? `<SVCURRENTCOMPANY>${xmlEscape(company.trim())}</SVCURRENTCOMPANY>` : "";
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>NypunLedgerList</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${companyXml}</STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="NypunLedgerList" ISMODIFY="No"><TYPE>Ledger</TYPE><FETCH>NAME</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

/** Read-only request: the companies currently open in Tally. */
export function companyListRequest(): string {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>NypunCompanyList</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="NypunCompanyList" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

/** Names from a collection export (<LEDGER NAME="…"> / <COMPANY NAME="…">). */
export function parseCollectionNames(reply: string, objectTag: "LEDGER" | "COMPANY"): string[] {
  const names = new Set<string>();
  const re = new RegExp(`<${objectTag}\\s+NAME="([^"]*)"`, "gi");
  for (const match of reply.matchAll(re)) names.add(xmlUnescape(match[1]).trim());
  if (objectTag === "COMPANY") {
    for (const match of reply.matchAll(/<NAME(?:\s[^>]*)?>([^<]+)<\/NAME>/gi)) names.add(xmlUnescape(match[1]).trim());
  }
  return [...names].filter(Boolean);
}

/** Tally import counts; null when the reply is not an import result. */
export function tallyImportCounts(reply: string): { created: number; altered: number; errors: number; exceptions: number; ignored: number } | null {
  const count = (tag: string): number | null => {
    const match = reply.match(new RegExp(`<${tag}\\s*>\\s*(\\d+)\\s*</${tag}\\s*>`, "i"));
    return match ? Number(match[1]) : null;
  };
  const created = count("CREATED");
  const altered = count("ALTERED");
  if (created === null || altered === null) return null;
  return { created, altered, errors: count("ERRORS") ?? 0, exceptions: count("EXCEPTIONS") ?? 0, ignored: count("IGNORED") ?? 0 };
}

/** LINEERROR messages from a Tally reply (deduplicated, unescaped). */
export function tallyLineErrors(reply: string): string[] {
  const out = new Set<string>();
  for (const match of reply.matchAll(/<LINEERROR(?:\s[^>]*)?>([\s\S]*?)<\/LINEERROR\s*>/gi)) {
    const text = xmlUnescape(match[1]).trim();
    if (text) out.add(text);
  }
  return [...out];
}

/** Tally responses can be HTTP 200 yet still report import errors. */
export function tallyReplyHasErrors(reply: string): boolean {
  if (/<LINEERROR(?:\s[^>]*)?>\s*[^<\s][\s\S]*?<\/LINEERROR\s*>/i.test(reply)) return true;
  if (/<ERRORS(?:\s[^>]*)?>\s*0*[1-9]\d*\s*<\/ERRORS\s*>/i.test(reply)) return true;
  if (/<EXCEPTIONS(?:\s[^>]*)?>\s*0*[1-9]\d*\s*<\/EXCEPTIONS\s*>/i.test(reply)) return true;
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
