import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import { checkTallyPort, DEFAULT_TALLY_ENDPOINT } from "@/lib/tally-client";
import { TALLY_VERSIONS } from "@/lib/tally-xml";
import { accountLedgerDefinitions, fetchTallyCompanies, fetchTallyLedgerNames, ledgerNamesFrom, missingNames } from "@/lib/tally-server";

/**
 * GET: Tally connection status + effective configuration, so the UI can show
 * whether the XML server is reachable before attempting a sync.
 */
export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const billing = await getBillingConfig(session.companyId);
  const endpoint = billing.tallyEndpoint || DEFAULT_TALLY_ENDPOINT;

  const [reachability, clientCount, invoiceCount, unsyncedCount, claims, logs] = await Promise.all([
    checkTallyPort(endpoint),
    db.client.count({ where: { companyId: session.companyId, isActive: true } }),
    db.invoice.count({ where: { companyId: session.companyId, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] } } }),
    db.invoice.count({ where: { companyId: session.companyId, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, tallySyncedAt: null, tallySyncClaimId: null } }),
    db.invoice.findMany({ where: { companyId: session.companyId, tallySyncClaimId: { not: null } }, select: { id: true, number: true, tallySyncClaimId: true, tallySyncClaimedAt: true }, orderBy: { tallySyncClaimedAt: "asc" }, take: 500 }),
    db.tallySyncLog.findMany({ where: { companyId: session.companyId, kind: { not: "STATUS" } }, orderBy: { createdAt: "desc" }, take: 6 }),
  ]);

  // Read-only look inside Tally: which companies are open and which of the
  // ledgers a push needs are still missing (party ledgers for active clients
  // plus the Sales/GST/Round Off ledgers).
  let tallyCompanies: string[] | null = null;
  let missingLedgers: string[] | null = null;
  if (reachability.reachable) {
    const [companies, ledgerNames, activeClients] = await Promise.all([
      fetchTallyCompanies(endpoint),
      fetchTallyLedgerNames(endpoint, billing.tallyCompany),
      db.client.findMany({ where: { companyId: session.companyId, isActive: true }, select: { code: true }, take: 500 }),
    ]);
    tallyCompanies = companies;
    if (ledgerNames) {
      const required = [...activeClients.map((c) => c.code), ...accountLedgerDefinitions(ledgerNamesFrom(billing)).map((d) => d.name)];
      missingLedgers = missingNames(required, ledgerNames);
    }
  }

  await db.tallySyncLog.create({
    data: {
      companyId: session.companyId,
      endpoint,
      version: billing.tallyVersion || "prime2.1",
      kind: "STATUS",
      status: reachability.reachable ? "SUCCESS" : "ERROR",
      message: reachability.detail,
      initiatedById: session.sub,
    },
  });

  return Response.json({
    endpoint,
    reachable: reachability.reachable,
    detail: reachability.detail,
    address: reachability.address ?? null,
    version: billing.tallyVersion || "prime2.1",
    educationMode: billing.tallyEducationMode === true,
    tallyCompany: billing.tallyCompany ?? null,
    tallyCompanies,
    missingLedgers,
    supportedVersions: Object.entries(TALLY_VERSIONS).map(([code, v]) => ({ code, name: v.name })),
    config: {
      companyGstin: billing.companyGstin ?? null,
      companyStateCode: billing.companyStateCode ?? null,
      salesLedger: billing.salesLedger,
      cgstLedger: billing.cgstLedger,
      sgstLedger: billing.sgstLedger,
      igstLedger: billing.igstLedger,
      roundOffLedger: billing.roundOffLedger,
    },
    counts: { clients: clientCount, syncableInvoices: invoiceCount, pendingSync: unsyncedCount },
    pendingReconciliation: claims,
    recentLogs: logs.map((l) => ({
      id: l.id,
      kind: l.kind,
      status: l.status,
      message: l.message,
      voucherCount: l.voucherCount,
      endpoint: l.endpoint,
      createdAt: l.createdAt,
    })),
  });
});

export const runtime = "nodejs";
