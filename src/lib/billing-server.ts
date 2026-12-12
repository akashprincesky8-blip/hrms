/**
 * Server-side billing configuration loader. The Billing & Tally settings live
 * per company in CompanySettings.billingJson (editable from the Settings UI);
 * environment variables act as optional fallbacks for self-hosted deployments.
 */

import { db } from "@/lib/db";
import { DEFAULT_BILLING, DEFAULT_TALLY_FALLBACKS, type BillingConfig } from "./billing";
export { DEFAULT_BILLING };

export async function getBillingConfig(companyId: string): Promise<BillingConfig> {
  const company = await db.company.findUnique({
    where: { id: companyId },
    select: { settings: { select: { billingJson: true } }, name: true },
  });
  const stored = (company?.settings?.billingJson ?? {}) as Record<string, unknown>;
  const str = (key: string, envKey?: string): string | undefined => {
    const value = stored[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (envKey && process.env[envKey]?.trim()) return process.env[envKey]!.trim();
    return undefined;
  };
  const num = (key: string): number | undefined => {
    const value = stored[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    return undefined;
  };

  return {
    companyGstin: str("companyGstin", "COMPANY_GSTIN"),
    companyStateCode: str("companyStateCode", "COMPANY_STATE_CODE"),
    companyAddress: str("companyAddress", "COMPANY_ADDRESS"),
    companyBank: str("companyBank", "COMPANY_BANK"),
    invoicePrefix: str("invoicePrefix") ?? DEFAULT_BILLING.invoicePrefix,
    salesLedger: str("salesLedger") ?? DEFAULT_BILLING.salesLedger,
    cgstLedger: str("cgstLedger") ?? DEFAULT_BILLING.cgstLedger,
    sgstLedger: str("sgstLedger") ?? DEFAULT_BILLING.sgstLedger,
    igstLedger: str("igstLedger") ?? DEFAULT_BILLING.igstLedger,
    roundOffLedger: str("roundOffLedger") ?? DEFAULT_BILLING.roundOffLedger,
    tallyEndpoint: str("tallyEndpoint", "TALLY_ENDPOINT") ?? DEFAULT_TALLY_FALLBACKS.tallyEndpoint,
    tallyVersion: str("tallyVersion") ?? DEFAULT_TALLY_FALLBACKS.tallyVersion,
    tallyCompany: str("tallyCompany", "TALLY_COMPANY"),
    tallyEducationMode: typeof stored.tallyEducationMode === "boolean"
      ? stored.tallyEducationMode
      : process.env.TALLY_EDUCATION_MODE === "true",
    defaultGstRate: num("defaultGstRate") ?? DEFAULT_BILLING.defaultGstRate,
    termsText: str("termsText"),
  };
}
