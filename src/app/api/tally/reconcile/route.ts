import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";

const schema = z.object({
  claimId: z.string().uuid(),
  // Reconcile individual invoices because Tally may partially import a batch.
  invoiceIds: z.array(z.string().min(1)).min(1).max(500),
  outcome: z.enum(["IMPORTED", "NOT_IMPORTED"]),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN"]);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid reconciliation request");
  const { claimId, outcome } = parsed.data;
  const invoiceIds = [...new Set(parsed.data.invoiceIds)];
  const now = new Date();
  const cutoff = new Date(now.getTime() - 2 * 60_000);
  await db.$transaction(async (tx) => {
    const result = await tx.invoice.updateMany({
      where: { id: { in: invoiceIds }, companyId: session.companyId, tallySyncClaimId: claimId, tallySyncClaimedAt: { lt: cutoff }, tallySyncedAt: null },
      data: { tallySyncClaimId: null, tallySyncClaimedAt: null, ...(outcome === "IMPORTED" ? { tallySyncedAt: now } : {}) },
    });
    if (result.count !== invoiceIds.length) throw new ApiError(409, "Claims changed, are still in flight, or do not belong to this company");
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "TALLY_RECONCILED", entity: "Invoice", metaJson: { claimId, invoiceIds, outcome } } });
  });
  return Response.json({ ok: true, reconciled: invoiceIds.length });
});
