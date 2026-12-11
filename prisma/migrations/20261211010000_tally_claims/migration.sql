-- Claims are durable even when the external outcome is unknown. Never retry
-- automatically: an operator must first reconcile with the Tally import log.
ALTER TABLE "Invoice" ADD COLUMN "tallySyncClaimId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "tallySyncClaimedAt" TIMESTAMP(3);
CREATE INDEX "Invoice_companyId_tallySyncClaimId_idx" ON "Invoice"("companyId", "tallySyncClaimId");
