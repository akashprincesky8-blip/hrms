-- AlterTable
ALTER TABLE "CompanySettings" ADD COLUMN     "disciplinePolicyJson" JSONB;

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "minWageIndustry" TEXT,
ADD COLUMN     "minWageZone" TEXT;

-- AlterTable
ALTER TABLE "Employee" ADD COLUMN     "skillCategory" TEXT;

-- AlterTable
ALTER TABLE "SafetyIncident" ADD COLUMN     "actionDueOn" DATE,
ADD COLUMN     "actionOwnerId" TEXT,
ADD COLUMN     "area" TEXT,
ADD COLUMN     "authorityRef" TEXT,
ADD COLUMN     "authorityReportedOn" DATE,
ADD COLUMN     "bodyPart" TEXT,
ADD COLUMN     "closedById" TEXT,
ADD COLUMN     "createdById" TEXT,
ADD COLUMN     "incidentNo" TEXT,
ADD COLUMN     "injuredEmployeeId" TEXT,
ADD COLUMN     "injuryNature" TEXT,
ADD COLUMN     "lostDays" INTEGER,
ADD COLUMN     "occurredAt" TIMESTAMP(3),
ADD COLUMN     "reportable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "rootCause" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "FineRecovery" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "payslipId" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FineRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FineRecovery_companyId_employeeId_idx" ON "FineRecovery"("companyId", "employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "FineRecovery_caseId_payslipId_key" ON "FineRecovery"("caseId", "payslipId");

-- CreateIndex
CREATE INDEX "SafetyIncident_companyId_status_reportedAt_idx" ON "SafetyIncident"("companyId", "status", "reportedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SafetyIncident_companyId_incidentNo_key" ON "SafetyIncident"("companyId", "incidentNo");

-- AddForeignKey
ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_injuredEmployeeId_fkey" FOREIGN KEY ("injuredEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "DisciplinaryCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- AlterTable
ALTER TABLE "Payslip" ADD COLUMN "locationId" TEXT;

-- CreateIndex
CREATE INDEX "Payslip_locationId_idx" ON "Payslip"("locationId");

-- AddForeignKey
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Stage 6 guards
-- Positive = recovered, negative = refunded after an appeal reduced the fine.
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_amount_nonzero" CHECK ("amount" <> 0);
ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_lostDays_nonneg" CHECK ("lostDays" IS NULL OR "lostDays" >= 0);
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_skillCategory_known" CHECK ("skillCategory" IS NULL OR "skillCategory" IN ('UNSKILLED','SEMI_SKILLED','SKILLED','HIGHLY_SKILLED','CLERICAL'));
