/**
 * Supplier (labour-provider) invoice rules shared by the invoice route and
 * its PDF. Pure functions: no database access.
 *
 * GST on a provider invoice is accepted only for an intra-state supply: the
 * provider's GSTIN must be registered in the same state as the company. The
 * company state comes from the Billing settings (state code or state name),
 * else from the company GSTIN, else from the plants when they all lie in one
 * state. Nothing is assumed about which state a company is in.
 */
import { SUPPLIER_INVOICE_GRACE_DAYS, gstinProblem, stateCodeFromGstin, stateCodeFromName, type BillingConfig } from "./billing";
import { INDIAN_STATES, normalizeStateCode } from "./plant-scope";

const STATE_NAMES = new Map<string, string>(INDIAN_STATES.map(([code, name]) => [code, name]));

/** Two-digit GST state code from "27", "Maharashtra" or a plant code such as "MH"; null when unknown. */
export function gstStateCode(value?: string | null): string | null {
  if (!value?.trim()) return null;
  const direct = stateCodeFromName(value);
  if (direct) return direct;
  const iso = normalizeStateCode(value);
  return iso ? stateCodeFromName(STATE_NAMES.get(iso) ?? null) : null;
}

/** The company's GST state: settings, then the company GSTIN, then a single plant state. */
export function companyGstState(billing: Pick<BillingConfig, "companyStateCode" | "companyGstin">, plantStates: (string | null | undefined)[] = []): string | null {
  const configured = gstStateCode(billing.companyStateCode) ?? stateCodeFromGstin(billing.companyGstin);
  if (configured) return configured;
  const states = new Set(plantStates.map((state) => gstStateCode(state)).filter((code): code is string => !!code));
  return states.size === 1 ? [...states][0] : null;
}

export interface SupplierGstInput {
  gst: number;
  companyState: string | null;
  companyGstin?: string | null;
  supplierGstin?: string | null;
  licenseNo?: string | null;
}

/** Why GST cannot be charged on this provider invoice, or null when it can (or when GST is zero). */
export function supplierGstProblem(input: SupplierGstInput): string | null {
  if (!(input.gst > 0)) return null;
  if (!input.companyGstin?.trim()) return "Record the company GSTIN in Settings before booking GST on a provider invoice. Use 0 for an unregistered provider.";
  if (!input.licenseNo?.trim()) return "Record the provider's labour licence before booking GST on its invoice.";
  if (!input.supplierGstin?.trim()) return "Enter the provider's GSTIN (or record it as the provider's GST licence) to book GST. Use 0 for an unregistered provider.";
  const problem = gstinProblem(input.supplierGstin);
  if (problem) return `Provider ${problem}`;
  if (!input.companyState) return "Set the company's GST state in Settings (Billing) so the place of supply can be checked.";
  const supplierState = stateCodeFromGstin(input.supplierGstin);
  if (supplierState !== input.companyState)
    return `The provider's GSTIN is registered in state ${supplierState}, the company in state ${input.companyState}. Only intra-state (CGST + SGST) provider invoices can be booked here.`;
  return null;
}

export { SUPPLIER_INVOICE_GRACE_DAYS };

/** Why `date` (YYYY-MM-DD) cannot be the date of a provider invoice for supply month `month` (YYYY-MM), or null. */
export function supplierInvoiceDateProblem(month: string, date: string): string | null {
  const [y, m] = month.split("-").map(Number);
  const first = Date.UTC(y, m - 1, 1);
  const last = Date.UTC(y, m, 0);
  const latest = last + SUPPLIER_INVOICE_GRACE_DAYS * 86_400_000;
  const [dy, dm, dd] = date.split("-").map(Number);
  const day = Date.UTC(dy, dm - 1, dd);
  if (day < first) return "The invoice date cannot be before its supply month";
  if (day > latest) {
    const until = new Date(latest).toISOString().slice(0, 10);
    return `The invoice date must be in the supply month or within ${SUPPLIER_INVOICE_GRACE_DAYS} days after it (by ${until})`;
  }
  return null;
}

/** CGST/SGST split for the PDF: intra-state unless both states are known and differ. */
export function isIntraStateSupply(companyState: string | null, supplierGstin?: string | null): boolean {
  const supplierState = stateCodeFromGstin(supplierGstin);
  return !companyState || !supplierState || companyState === supplierState;
}
