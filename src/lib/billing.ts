/**
 * Billing helpers — GST math, invoice numbering and INR amount-in-words.
 * Pure functions only (unit-tested in tests/billing.test.ts); no DB access
 * so the same logic powers the API routes and the Tally XML exporter.
 */

export interface BillingConfig {
  companyGstin?: string;
  companyStateCode?: string; // e.g. "27" (Maharashtra)
  companyAddress?: string;
  companyBank?: string;
  invoicePrefix?: string; // default INV
  salesLedger?: string; // Tally ledger names
  cgstLedger?: string;
  sgstLedger?: string;
  igstLedger?: string;
  roundOffLedger?: string;
  tallyEndpoint?: string;
  tallyVersion?: string;
  /** Company name to target when several companies are open in Tally. */
  tallyCompany?: string;
  /** TallyPrime Educational mode: vouchers only on the 1st, 2nd and 31st. */
  tallyEducationMode?: boolean;
  defaultGstRate?: number;
  termsText?: string;
}

export const DEFAULT_BILLING: Required<
  Pick<BillingConfig, "invoicePrefix" | "salesLedger" | "cgstLedger" | "sgstLedger" | "igstLedger" | "roundOffLedger" | "tallyEndpoint" | "tallyVersion" | "defaultGstRate">
> = {
  invoicePrefix: "INV",
  salesLedger: "Sales",
  cgstLedger: "CGST",
  sgstLedger: "SGST",
  igstLedger: "IGST",
  roundOffLedger: "Round Off",
  tallyEndpoint: "http://localhost:9000",
  tallyVersion: "prime2.1",
  defaultGstRate: 18,
};

/** Fallbacks used when neither settings nor env provide a value. */
export const DEFAULT_TALLY_FALLBACKS = {
  tallyEndpoint: DEFAULT_BILLING.tallyEndpoint,
  tallyVersion: DEFAULT_BILLING.tallyVersion,
} as const;

/** GST rate slabs in force from 22 Sep 2025 (GST rate rationalisation). */
export const GST_RATES = [0, 5, 18, 40] as const;
/** Rates still accepted for goods notified at the old slabs and for older invoices. */
export const LEGACY_GST_RATES = [12, 28] as const;
export const ALLOWED_GST_RATES: readonly number[] = [...GST_RATES, ...LEGACY_GST_RATES].sort((a, b) => a - b);

/**
 * Providers usually raise the invoice for a supply month after it ends (for
 * November, an invoice dated in early December). A provider invoice may be
 * dated in its supply month or up to this many days after the month's last
 * day (see supplierInvoiceDateProblem in contractor-invoice.ts). A product
 * setting, not a statutory figure: change it here if providers bill later.
 */
export const SUPPLIER_INVOICE_GRACE_DAYS = 45;

/** GST state codes by state / union territory name (GSTN list). */
const GST_STATE_CODES: Record<string, string> = {
  "jammu and kashmir": "01", "himachal pradesh": "02", "punjab": "03", "chandigarh": "04", "uttarakhand": "05",
  "haryana": "06", "delhi": "07", "rajasthan": "08", "uttar pradesh": "09", "bihar": "10", "sikkim": "11",
  "arunachal pradesh": "12", "nagaland": "13", "manipur": "14", "mizoram": "15", "tripura": "16", "meghalaya": "17",
  "assam": "18", "west bengal": "19", "jharkhand": "20", "odisha": "21", "orissa": "21", "chhattisgarh": "22",
  "madhya pradesh": "23", "gujarat": "24", "dadra and nagar haveli and daman and diu": "26", "daman and diu": "26",
  "dadra and nagar haveli": "26", "maharashtra": "27", "karnataka": "29", "goa": "30", "lakshadweep": "31",
  "kerala": "32", "tamil nadu": "33", "puducherry": "34", "pondicherry": "34", "andaman and nicobar islands": "35",
  "telangana": "36", "andhra pradesh": "37", "ladakh": "38",
};

/** GST state code from a state name ("Maharashtra", "Tamil Nadu") or a two-digit code ("27"). */
export function stateCodeFromName(state?: string | null): string | null {
  if (!state) return null;
  const value = state.trim().toLowerCase().replace(/&/g, "and").replace(/\s+/g, " ");
  if (/^\d{2}$/.test(value)) return Number(value) >= 1 && Number(value) <= 38 ? value : null;
  return GST_STATE_CODES[value] ?? null;
}

/** Place of supply for a client: the GSTIN when registered, else the recorded state. */
export function clientStateCode(client: { gstin?: string | null; state?: string | null }): string | null {
  return stateCodeFromGstin(client.gstin) ?? stateCodeFromName(client.state);
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Extract the two-letter state code from a GSTIN (first two digits).
 * Returns null for missing or structurally invalid GSTINs.
 */
export function stateCodeFromGstin(gstin?: string | null): string | null {
  if (!gstin) return null;
  const trimmed = gstin.trim().toUpperCase();
  if (!/^\d{2}[A-Z0-9]{13}$/.test(trimmed)) return null;
  const code = trimmed.slice(0, 2);
  // Every GST state code is a number between 01 and 38 (with legacy 99 probes excluded).
  const n = Number(code);
  return n >= 1 && n <= 38 ? code : null;
}

export interface InvoiceLineInput {
  description: string;
  hsnCode?: string | null;
  qty: number;
  rate: number;
  gstRate: number;
}

export interface ComputedTotals {
  subtotal: number;
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  roundOff: number;
  total: number;
  lineAmounts: number[]; // net-of-discount amount per line (proportional split)
  isInterState: boolean;
}

/**
 * Compute invoice totals the way Tally and GSTR expect them:
 * - the header discount is allocated across lines proportionally,
 * - intra-state splits GST into equal CGST and SGST (each at half the rate),
 * - inter-state books the full tax as IGST,
 * - the grand total is rounded to the nearest rupee with the difference
 *   stored as round-off so the voucher always balances to the paisa.
 */
export function computeTotals(
  lines: InvoiceLineInput[],
  opts: { discount?: number; companyStateCode?: string | null; clientStateCode?: string | null; roundOff?: boolean } = {},
): ComputedTotals {
  const subtotal = round2(lines.reduce((a, l) => a + l.qty * l.rate, 0));
  const discount = round2(Math.min(Math.max(opts.discount ?? 0, 0), subtotal));
  const taxable = round2(subtotal - discount);
  const factor = subtotal > 0 ? taxable / subtotal : 1;
  const lineAmounts = lines.map((l) => round2(l.qty * l.rate * factor));

  // Total GST = sum over lines of net amount * rate.
  const exactTax = lineAmounts.reduce((a, amt, i) => a + (amt * lines[i].gstRate) / 100, 0);

  const companyState = opts.companyStateCode ?? null;
  const clientState = opts.clientStateCode ?? null;
  // Unknown states default to intra-state (CGST+SGST), the common case.
  const isInterState = Boolean(companyState && clientState && companyState !== clientState);

  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (isInterState) {
    igst = round2(exactTax);
  } else {
    // CGST and SGST are each levied at half the rate, so they are equal;
    // the total tax is their sum (it can differ from a single rounding of
    // the combined rate by one paisa).
    cgst = round2(exactTax / 2);
    sgst = cgst;
  }
  const totalTax = round2(cgst + sgst + igst);

  const gross = round2(taxable + totalTax);
  let roundOff = 0;
  let total = gross;
  if (opts.roundOff !== false) {
    total = Math.round(gross);
    roundOff = round2(total - gross);
  }

  return { subtotal, discount, taxable, cgst, sgst, igst, roundOff, total, lineAmounts, isInterState };
}

/**
 * Next invoice number for a company: PREFIX-FY-0001 where FY is the
 * Indian financial year (April–March) the invoice date falls into.
 */
export function nextInvoiceNumber(date: Date, prefix = DEFAULT_BILLING.invoicePrefix, existingNumbers: string[] = []): string {
  const fy = indianFinancialYear(date);
  const safePrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp(`^${safePrefix}-${fy}-(\\d+)$`);
  const max = existingNumbers.reduce((m, n) => {
    const match = rx.exec(n);
    return match ? Math.max(m, Number(match[1])) : m;
  }, 0);
  return `${prefix}-${fy}-${String(max + 1).padStart(4, "0")}`;
}

/** Indian financial year label (Apr–Mar), e.g. 2026-27. */
export function indianFinancialYear(date: Date): string {
  const year = date.getUTCFullYear();
  // January–March belong to the FY that started the previous April.
  const startYear = date.getUTCMonth() >= 3 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, "0");
  return `${startYear}-${endShort}`;
}

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n];
  const t = TENS[Math.floor(n / 10)];
  const o = ONES[n % 10];
  return o ? `${t} ${o}` : t;
}

function threeDigits(n: number): string {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} Hundred`);
  if (rest) parts.push(twoDigits(rest));
  return parts.join(" ");
}

/** Indian numbering (crore / lakh / thousand) — for the invoice PDF footer. */
export function amountInWordsINR(value: number): string {
  const negative = value < 0;
  const abs = Math.abs(value);
  let rupees = Math.floor(abs);
  let paise = Math.round((abs - rupees) * 100);
  if (paise === 100) { // e.g. 2.996 rounds the paise up into a whole rupee
    rupees += 1;
    paise = 0;
  }

  const parts: string[] = [];
  if (rupees === 0 && paise === 0) return "Zero Rupees Only";

  if (rupees > 0 || paise === 0) {
    const chunks: string[] = [];
    const crore = Math.floor(rupees / 10_000_000);
    const lakh = Math.floor((rupees % 10_000_000) / 100_000);
    const thousand = Math.floor((rupees % 100_000) / 1_000);
    const hundreds = rupees % 1_000;

    if (crore) chunks.push(`${threeDigits(crore)} Crore`);
    if (lakh) chunks.push(`${twoDigits(lakh)} Lakh`);
    if (thousand) chunks.push(`${twoDigits(thousand)} Thousand`);
    if (hundreds) chunks.push(threeDigits(hundreds));

    const words = chunks.join(" ").replace(/\s+/g, " ").trim();
    parts.push(words ? `${words} ${rupees === 1 ? "Rupee" : "Rupees"}` : "");
  }
  if (paise > 0) parts.push(`${twoDigits(paise)} ${paise === 1 ? "Paise" : "Paise"}`);

  return `${negative ? "Minus " : ""}${parts.filter(Boolean).join(" and ")} Only`;
}

/** Validate a GSTIN checksum-free structure; used by API input schemas. */
export function isValidGstin(gstin?: string | null): boolean {
  if (!gstin) return true; // optional
  return /^[0-9]{2}[A-Z0-9]{13}$/.test(gstin.trim().toUpperCase());
}

/**
 * Why a client's GSTIN can't be accepted, or null. Checks the structure
 * (state code 01–38 + PAN + entity digit + "Z" + check character) and that
 * the GSTIN's state agrees with the State field, which would otherwise
 * silently decide IGST vs CGST+SGST the wrong way.
 */
export function gstinProblem(gstin?: string | null, state?: string | null): string | null {
  if (!gstin?.trim()) return null;
  const value = gstin.trim().toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value)) return "GSTIN must be 15 characters: 2-digit state code, PAN, entity number, Z and a check character";
  const code = stateCodeFromGstin(value);
  if (!code) return "GSTIN starts with an unknown state code";
  const named = stateCodeFromName(state);
  if (state?.trim() && named && named !== code) return `GSTIN is registered in state ${code} but the State field says ${state.trim()} (${named})`;
  return null;
}
