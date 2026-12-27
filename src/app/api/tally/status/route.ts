import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import { checkTallyPort, DEFAULT_TALLY_ENDPOINT } from "@/lib/tally-client";
import { TALLY_VERSIONS } from "@/lib/tally-xml";
import { accountLedgerDefinitions, fetchTallyCompanies, fetchTallyLedgerNames, ledgerNamesFrom, missingNames } from "@/lib/tally-server";

/**
 * GET: Tally connection status + effective configuration, so the UI can show
 * whether the XML server is reachable before attempting a sync.
 *
 * Opening the Tally tab must not contact Tally: without `?probe=1` nothing
 * is sent to the Tally endpoint; the answer carries the last recorded check
 * (`lastCheck`, from the STATUS log) and `probed: false`. Only an explicit
 * "Check connection" (`?probe=1`) opens the TCP connection, reads the open
 * companies and ledger names, and records a STATUS log row.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const probe = new URL(req.url).searchParams.get("probe") === "1";
  const billing = await getBillingConfig(session.companyId);
  const endpoint = billing.tallyEndpoint || DEFAULT_TALLY_ENDPOINT;

  const [reachability, lastStatus, clientCount, invoiceCount, unsyncedCount, claims, logs] = await Promise.all([
    probe ? checkTallyPort(endpoint) : Promise.resolve(null),
    probe ? Promise.resolve(null) : db.tallySyncLog.findFirst({ where: { companyId: session.companyId, kind: "STATUS" }, orderBy: { createdAt: "desc" }, select: { status: true, message: true, createdAt: true, endpoint: true } }),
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
  if (reachability?.reachable) {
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

  if (reachability) {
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
  }
  const lastCheck = lastStatus ? { at: lastStatus.createdAt, reachable: lastStatus.status === "SUCCESS", detail: lastStatus.message, endpoint: lastStatus.endpoint } : null;

  return Response.json({
    endpoint,
    probed: !!reachability,
    // Without a probe nothing is claimed: reachable stays false until "Check connection".
    reachable: reachability?.reachable ?? false,
    detail: reachability
      ? reachability.detail
      : lastCheck
        ? `Not checked now: the last check found Tally ${lastCheck.reachable ? "reachable" : "not reachable"}. Click "Check connection" to contact it again.`
        : 'Not checked yet. Click "Check connection" to contact Tally; opening this tab does not contact it.',
    lastCheck,
    address: reachability?.address ?? null,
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
