/**
 * Server-side Tally helpers shared by the export, sync, masters and status
 * routes: building voucher XML from invoice rows with the company's billing
 * settings, and read-only lookups against the Tally XML server (open
 * companies, existing ledgers) so a push can be checked before it is sent.
 */

import type { BillingConfig } from "./billing";
import { postTallyXml } from "./tally-client";
import {
  accountLedgerDefinitions,
  companyListRequest,
  ledgerListRequest,
  parseCollectionNames,
  voucherXml,
  type Numeric,
  type TallyLedgerNames,
  type TallyVersion,
} from "./tally-xml";

export interface InvoiceForTally {
  number: string;
  date: Date;
  notes: string | null;
  subtotal: Numeric;
  discount: Numeric;
  cgst: Numeric;
  sgst: Numeric;
  igst: Numeric;
  roundOff: Numeric;
  total: Numeric;
  client: { code: string; name: string } | null;
  lines: { description: string; qty: Numeric; rate: Numeric; amount: Numeric }[];
}

export function ledgerNamesFrom(billing: BillingConfig): TallyLedgerNames {
  return {
    salesLedger: billing.salesLedger as string,
    cgstLedger: billing.cgstLedger as string,
    sgstLedger: billing.sgstLedger as string,
    igstLedger: billing.igstLedger as string,
    roundOffLedger: billing.roundOffLedger as string,
  };
}

export function invoiceVouchers(invoices: InvoiceForTally[], billing: BillingConfig, version: TallyVersion): string[] {
  const ledgers = ledgerNamesFrom(billing);
  return invoices.map((inv) =>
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
        lines: inv.lines,
      },
      ledgers,
      { version, educationMode: billing.tallyEducationMode === true },
    ),
  );
}

/** Ledgers a batch of vouchers posts to, keyed by ledger name. */
export function ledgersUsedBy(invoices: InvoiceForTally[], billing: BillingConfig): string[] {
  const ledgers = ledgerNamesFrom(billing);
  const used = new Set<string>([ledgers.salesLedger]);
  for (const inv of invoices) {
    if (inv.client?.code) used.add(inv.client.code);
    if (Number(inv.cgst) > 0) used.add(ledgers.cgstLedger);
    if (Number(inv.sgst) > 0) used.add(ledgers.sgstLedger);
    if (Number(inv.igst) > 0) used.add(ledgers.igstLedger);
    if (Number(inv.roundOff) !== 0) used.add(ledgers.roundOffLedger);
  }
  return [...used];
}

/** Case-insensitive name lookup: Tally ledger names are not case-sensitive. */
export function missingNames(required: string[], existing: string[]): string[] {
  const have = new Set(existing.map((n) => n.trim().toLowerCase()));
  return required.filter((n) => !have.has(n.trim().toLowerCase()));
}

/**
 * Ledger names in the target Tally company, or null when Tally could not
 * answer (older releases, a company that is not open, network trouble). A
 * null result never blocks a push; it only skips the pre-flight check.
 */
export async function fetchTallyLedgerNames(endpoint: string, company?: string): Promise<string[] | null> {
  try {
    const reply = await postTallyXml(endpoint, ledgerListRequest(company));
    if (!/<COLLECTION/i.test(reply.body)) return null;
    return parseCollectionNames(reply.body, "LEDGER");
  } catch {
    return null;
  }
}

export async function fetchTallyCompanies(endpoint: string): Promise<string[] | null> {
  try {
    const reply = await postTallyXml(endpoint, companyListRequest());
    if (!/<COLLECTION/i.test(reply.body)) return null;
    return parseCollectionNames(reply.body, "COMPANY");
  } catch {
    return null;
  }
}

export { accountLedgerDefinitions };
