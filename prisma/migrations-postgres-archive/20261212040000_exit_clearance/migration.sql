CREATE TABLE "ExitCase"(
 id TEXT PRIMARY KEY,"employeeId" TEXT NOT NULL REFERENCES "Employee"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 "lastDay" DATE NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"preparedBy" TEXT NOT NULL,
 handover JSONB NOT NULL,breakdown JSONB NOT NULL,net DECIMAL(14,2) NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING',
 reviewer TEXT,note TEXT,"paymentRef" TEXT,"paidAt" TIMESTAMP(3),"paidOn" DATE);
ALTER TABLE "ExitCase" ADD CONSTRAINT exit_payment_order CHECK ("paidOn" IS NULL OR "paidOn">="lastDay");
CREATE INDEX "ExitCase_employeeId_lastDay_idx" ON "ExitCase"("employeeId","lastDay");
CREATE UNIQUE INDEX exit_case_once ON "ExitCase"("employeeId","lastDay") WHERE status <> 'REJECTED';
ALTER TABLE "AdvanceDue" ADD COLUMN "settlementId" TEXT REFERENCES "ExitCase"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 ADD CONSTRAINT advance_one_destination CHECK ("runId" IS NULL OR "settlementId" IS NULL);
