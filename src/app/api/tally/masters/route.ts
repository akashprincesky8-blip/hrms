import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import { postTallyXml } from "@/lib/tally-client";
import { accountLedgerXml, envelope, isTallyVersion, ledgerXml, tallyImportCounts, tallyLineErrors, type TallyVersion } from "@/lib/tally-xml";
import { accountLedgerDefinitions, fetchTallyLedgerNames, ledgerNamesFrom, missingNames } from "@/lib/tally-server";

const MAX_ROWS = 500;

/**
 * POST /api/tally/masters — create the ledgers that pushed vouchers need:
 * one party ledger per active client (Sundry Debtors / Creditors) plus the
 * Sales, CGST, SGST, IGST and Round Off ledgers named in Billing settings.
 *
 * Only ledgers missing from the Tally company are sent, so existing ledgers
 * (and any GST configuration the accountant set on them) are never altered.
 * Masters are idempotent by name, which makes this safe to run repeatedly.
 */
export const POST = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const billing = await getBillingConfig(session.companyId);
  const endpoint = billing.tallyEndpoint?.trim();
  if (!endpoint) return jsonError("Configure a Tally endpoint before pushing masters");
  const ledgers = ledgerNamesFrom(billing);
  if (Object.values(ledgers).some((name) => !name?.trim())) return jsonError("Configure all Tally ledger names before pushing masters");
  const versionParam = billing.tallyVersion || "prime2.1";
  if (!isTallyVersion(versionParam)) return jsonError("Unsupported Tally version. Use: erp9, prime2.0, prime2.1");
  const version = versionParam as TallyVersion;
  const company = billing.tallyCompany;

  const existing = await fetchTallyLedgerNames(endpoint, company);
  if (!existing) {
    return jsonError("Could not read the ledger list from Tally. Make sure Tally is running with a company open and the XML server enabled.", 502);
  }

  const clients = await db.client.findMany({
    where: { companyId: session.companyId, isActive: true },
    orderBy: { code: "asc" },
    take: MAX_ROWS + 1,
  });
  if (clients.length > MAX_ROWS) return jsonError(`Masters push is limited to ${MAX_ROWS} clients`, 413);

  const missingParty = new Set(missingNames(clients.map((c) => c.code), existing).map((n) => n.toLowerCase()));
  const missingAccounts = new Set(missingNames(accountLedgerDefinitions(ledgers).map((d) => d.name), existing).map((n) => n.toLowerCase()));
  const messages = [
    ...clients.filter((c) => missingParty.has(c.code.toLowerCase())).map((c) => ledgerXml(c, { version })),
    ...accountLedgerDefinitions(ledgers).filter((d) => missingAccounts.has(d.name.toLowerCase())).map(accountLedgerXml),
  ];
  const created = [
    ...clients.filter((c) => missingParty.has(c.code.toLowerCase())).map((c) => c.code),
    ...accountLedgerDefinitions(ledgers).filter((d) => missingAccounts.has(d.name.toLowerCase())).map((d) => d.name),
  ];

  if (messages.length === 0) {
    return Response.json({ ok: true, created: 0, names: [], message: "All required ledgers already exist in Tally." });
  }

  const xml = envelope(messages, { reportName: "All Masters", version, company });
  let reply: { ok: boolean; status: number; body: string };
  try {
    reply = await postTallyXml(endpoint, xml);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Masters push failed";
    await db.tallySyncLog.create({
      data: { companyId: session.companyId, endpoint, version, kind: "SYNC_MASTERS", status: "ERROR", message: message.slice(0, 500), initiatedById: session.sub },
    });
    return jsonError(message, 502);
  }

  const counts = tallyImportCounts(reply.body);
  const done = counts ? counts.created + counts.altered : 0;
  if (!reply.ok || !counts || done !== messages.length) {
    const reason = tallyLineErrors(reply.body).slice(0, 3).join(" · ") || `Tally created ${done} of ${messages.length} ledger(s)`;
    await db.tallySyncLog.create({
      data: { companyId: session.companyId, endpoint, version, kind: "SYNC_MASTERS", status: "ERROR", voucherCount: done, message: reason.slice(0, 500), initiatedById: session.sub },
    });
    return jsonError(`Tally did not create every ledger: ${reason}. Re-run “Push masters” — existing ledgers are skipped.`, 502);
  }

  await db.tallySyncLog.create({
    data: {
      companyId: session.companyId,
      endpoint,
      version,
      kind: "SYNC_MASTERS",
      status: "SUCCESS",
      voucherCount: done,
      message: `Created ${done} ledger(s) in Tally: ${created.join(", ")}`.slice(0, 500),
      initiatedById: session.sub,
    },
  });
  return Response.json({ ok: true, created: done, names: created, message: `Created ${done} ledger(s) in Tally.` });
});

export const runtime = "nodejs";
