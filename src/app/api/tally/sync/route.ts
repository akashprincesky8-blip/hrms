import { z } from "zod";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { getBillingConfig } from "@/lib/billing-server";
import { postTallyXml, MAX_TALLY_XML_BYTES } from "@/lib/tally-client";
import { envelope, isTallyVersion, tallyImportCounts, tallyLineErrors, tallyReplyConfirmsImport, type TallyVersion } from "@/lib/tally-xml";
import { fetchTallyLedgerNames, invoiceVouchers, ledgersUsedBy, missingNames } from "@/lib/tally-server";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";

const MAX_ROWS = 500;
const MAX_VOUCHER_DAYS = 92;

const syncSchema = z.object({
  from: dateOnlySchema,
  to: dateOnlySchema,
  endpoint: z.string().max(200).optional(),
  version: z.string().optional(),
});

/**
 * POST /api/tally/sync — build Sales vouchers from issued invoices in the
 * date range and push them straight to the Tally XML/HTTP server
 * (usually http://<tally-machine>:9000 on the same LAN).
 *
 * Imports are NOT idempotent: pushing the same voucher twice creates
 * duplicates in Tally, so successfully pushed invoices are stamped
 * tallySyncedAt and excluded from later pushes unless re-exported manually.
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = syncSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid sync request"));
  const { from, to, endpoint: endpointOverride, version: versionOverride } = parsed.data;
  // The endpoint is a server-side connection target: only an administrator
  // may point a push somewhere other than the endpoint saved in Settings
  // (which only an administrator can change), so HR cannot probe the LAN.
  if (endpointOverride?.trim() && session.role !== "ADMIN") return jsonError("Only an administrator can push to an endpoint other than the one in Settings", 403);

  const billing = await getBillingConfig(session.companyId);
  const endpoint = endpointOverride?.trim() || billing.tallyEndpoint?.trim();
  if (!endpoint) return jsonError("Configure a Tally endpoint before syncing");
  const requiredLedgers = [billing.salesLedger, billing.cgstLedger, billing.sgstLedger, billing.igstLedger, billing.roundOffLedger];
  if (requiredLedgers.some((ledger) => !ledger?.trim())) return jsonError("Configure all Tally ledger names before syncing");
  const versionParam = versionOverride?.trim() || billing.tallyVersion || "prime2.1";
  if (!isTallyVersion(versionParam)) return jsonError("Unsupported Tally version. Use: erp9, prime2.0, prime2.1");
  const version = versionParam as TallyVersion;

  const fromDay = parseDateOnly(from)!;
  const toDay = parseDateOnly(to)!;
  if (toDay < fromDay) return jsonError("The to date must be on or after the from date");
  const days = (toDay.getTime() - fromDay.getTime()) / 86_400_000 + 1;
  if (days > MAX_VOUCHER_DAYS) return jsonError(`Sync is limited to ${MAX_VOUCHER_DAYS} days per request`);

  // Only invoices that have not been pushed yet (tallySyncedAt is null).
  const invoices = await db.invoice.findMany({
    where: {
      companyId: session.companyId,
      date: { gte: fromDay, lt: new Date(toDay.getTime() + 86_400_000) },
      status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] },
      tallySyncedAt: null, tallySyncClaimId: null,
    },
    include: {
      client: { select: { code: true, name: true } },
      lines: { orderBy: { id: "asc" } },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    take: MAX_ROWS + 1,
  });
  if (invoices.length > MAX_ROWS) return jsonError(`Sync is limited to ${MAX_ROWS} invoices per request`, 413);
  if (invoices.length === 0) {
    return jsonError("No pending invoices in this range (already-synced invoices are excluded to avoid duplicates)");
  }

  const company = billing.tallyCompany;
  const xml = envelope(invoiceVouchers(invoices, billing, version), { reportName: "Vouchers", version, company });

  if (Buffer.byteLength(xml, "utf8") > MAX_TALLY_XML_BYTES) {
    return jsonError("Sync payload exceeds the 5 MB XML limit; use a smaller date range", 413);
  }

  // Pre-flight (read-only): every ledger the vouchers post to must already
  // exist in the Tally company, otherwise Tally rejects the whole batch with
  // "Ledger '…' does not exist!". Checked before claiming, so nothing needs
  // reconciliation. If Tally cannot list ledgers the push proceeds unchecked.
  const existingLedgers = await fetchTallyLedgerNames(endpoint, company);
  if (existingLedgers) {
    const missing = missingNames(ledgersUsedBy(invoices, billing), existingLedgers);
    if (missing.length) {
      return jsonError(`These ledgers do not exist in Tally yet: ${missing.join(", ")}. Use “Push masters” first, then push the vouchers again.`, 409);
    }
  }

  // Claim every invoice before sending. A crash, timeout, partial import, or
  // failed local commit leaves the claim in place for manual reconciliation.
  const claimId = randomUUID();
  await db.$transaction(async (tx) => {
    for (const invoice of invoices) {
      const claim = await tx.invoice.updateMany({
        where: { id: invoice.id, companyId: session.companyId, tallySyncedAt: null, tallySyncClaimId: null, updatedAt: invoice.updatedAt, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] } },
        data: { tallySyncClaimId: claimId, tallySyncClaimedAt: new Date() },
      });
      if (claim.count !== 1) throw new ApiError(409, "Invoices changed or are already being synced; reload and try again");
    }
  });

  try {
    const result = await postTallyXml(endpoint, xml);
    const counts = tallyImportCounts(result.body);
    const lineErrors = tallyLineErrors(result.body);
    // Tally answered with an import result that created/altered nothing: the
    // batch definitely did not land, so release the claim instead of leaving
    // the invoices stuck in reconciliation.
    if (counts && counts.created + counts.altered === 0) {
      await db.invoice.updateMany({
        where: { companyId: session.companyId, tallySyncClaimId: claimId, tallySyncedAt: null },
        data: { tallySyncClaimId: null, tallySyncClaimedAt: null },
      });
      const reason = (lineErrors.length ? lineErrors.slice(0, 3).join(" · ") : "Tally rejected every voucher in the batch")
        .replace(/\s+/g, " ").replace(/[.\s]+$/, "");
      await db.tallySyncLog.create({
        data: {
          companyId: session.companyId,
          endpoint,
          version,
          kind: "SYNC",
          status: "ERROR",
          voucherCount: 0,
          message: `Tally imported nothing: ${reason}`.slice(0, 500),
          initiatedById: session.sub,
        },
      });
      const eduHint = /voucher date is missing/i.test(reason) && !billing.tallyEducationMode
        ? " Tally is probably in Educational mode — turn on “Tally Educational mode” in Settings → Billing & Tally."
        : "";
      return jsonError(`Tally imported nothing: ${reason}.${eduHint} Nothing was marked as synced; fix the cause and push again.`, 502);
    }
    if (!result.ok || !tallyReplyConfirmsImport(result.body, invoices.length)) {
      await db.tallySyncLog.create({
        data: {
          companyId: session.companyId,
          endpoint,
          version,
          kind: "SYNC",
          status: "ERROR",
          voucherCount: 0,
          message: `Tally import was incomplete or unconfirmed (HTTP ${result.status}). Review the Tally import log before retrying.`,
          initiatedById: session.sub,
        },
      });
      return jsonError(`Tally import was incomplete or unconfirmed. Reconcile claim ${claimId} against the Tally import log before retrying.`, 502);
    }

    const now = new Date();
    await db.$transaction([
      ...invoices.map((inv) =>
        db.invoice.update({ where: { id: inv.id }, data: { tallySyncedAt: now, tallySyncVersion: version, tallySyncClaimId: null, tallySyncClaimedAt: null } }),
      ),
      db.tallySyncLog.create({
        data: {
          companyId: session.companyId,
          endpoint,
          version,
          kind: "SYNC",
          status: "SUCCESS",
          voucherCount: invoices.length,
          message: `Pushed ${invoices.length} sales voucher(s) to Tally${billing.tallyEducationMode ? " (Educational mode dates: 1/2/31)" : ""}. Verify the import results inside Tally.`,
          initiatedById: session.sub,
        },
      }),
    ]);

    return Response.json({
      ok: true,
      pushed: invoices.length,
      numbers: invoices.map((i) => i.number),
      version,
      endpoint,
      educationMode: billing.tallyEducationMode === true,
      message: "Tally accepted the XML. Verify the import results in Tally — HTTP success alone is not proof of import.",
      tallyResponse: result.body.slice(0, 2000),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed";
    await db.tallySyncLog.create({
      data: {
        companyId: session.companyId,
        endpoint,
        version,
        kind: "SYNC",
        status: "ERROR",
        voucherCount: 0,
        message: message.slice(0, 500),
        initiatedById: session.sub,
      },
    });
    return jsonError(`${message}. Reconcile claim ${claimId} against Tally before retrying`, err instanceof Error && "status" in err ? Number((err as { status?: number }).status) || 502 : 502);
  }
});

export const runtime = "nodejs";
