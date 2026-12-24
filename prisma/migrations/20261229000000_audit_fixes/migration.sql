-- DropForeignKey
ALTER TABLE "LeaveBalance" DROP CONSTRAINT "LeaveBalance_leaveTypeId_fkey";

-- DropForeignKey
ALTER TABLE "LeaveRequest" DROP CONSTRAINT "LeaveRequest_leaveTypeId_fkey";

-- DropForeignKey
ALTER TABLE "Payslip" DROP CONSTRAINT "Payslip_employeeId_fkey";

-- DropForeignKey
ALTER TABLE "Payslip" DROP CONSTRAINT "Payslip_locationId_fkey";

-- DropForeignKey
ALTER TABLE "Separation" DROP CONSTRAINT "Separation_employeeId_fkey";

-- DropForeignKey
ALTER TABLE "EmployeeStatusHistory" DROP CONSTRAINT "EmployeeStatusHistory_employeeId_fkey";

-- AlterTable
ALTER TABLE "Employee" ADD COLUMN     "epsEligible" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "higherPensionOpted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pfApplicable" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "ptExempt" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "LeaveType" ADD COLUMN     "accrualMode" TEXT NOT NULL DEFAULT 'ANNUAL',
ADD COLUMN     "sandwichRule" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "annualQuota" SET DATA TYPE DECIMAL(6,2),
ALTER COLUMN "accrualPerMonth" SET DATA TYPE DECIMAL(6,2),
ALTER COLUMN "maxCarryForward" SET DATA TYPE DECIMAL(6,2);

-- AlterTable
ALTER TABLE "LeaveBalance" ALTER COLUMN "entitled" SET DATA TYPE DECIMAL(6,2),
ALTER COLUMN "used" SET DATA TYPE DECIMAL(6,2),
ALTER COLUMN "pending" SET DATA TYPE DECIMAL(6,2),
ALTER COLUMN "carriedForward" SET DATA TYPE DECIMAL(6,2);

-- AlterTable
ALTER TABLE "LeaveRequest" ALTER COLUMN "days" SET DATA TYPE DECIMAL(6,2);

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "ownerKind" TEXT NOT NULL DEFAULT 'EMPLOYEE';

-- AlterTable
ALTER TABLE "CanteenConsumption" ADD COLUMN     "exitCaseId" TEXT;

-- AlterTable
ALTER TABLE "FineRecovery" ADD COLUMN     "exitCaseId" TEXT,
ALTER COLUMN "payslipId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "CompOffCredit" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "sourceId" TEXT,
    "earnedOn" DATE NOT NULL,
    "expiresOn" DATE,
    "days" DECIMAL(6,2) NOT NULL,
    "usedDays" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "expiredDays" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompOffCredit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CompOffCredit_employeeId_leaveTypeId_expiresOn_idx" ON "CompOffCredit"("employeeId", "leaveTypeId", "expiresOn");

-- CreateIndex
CREATE INDEX "CompOffCredit_companyId_expiresOn_idx" ON "CompOffCredit"("companyId", "expiresOn");

-- CreateIndex
CREATE INDEX "Document_companyId_ownerKind_idx" ON "Document"("companyId", "ownerKind");

-- CreateIndex
CREATE INDEX "Document_employeeId_idx" ON "Document"("employeeId");

-- CreateIndex
CREATE INDEX "Document_expiryDate_idx" ON "Document"("expiryDate");

-- CreateIndex
CREATE INDEX "AuditLog_companyId_entity_entityId_idx" ON "AuditLog"("companyId", "entity", "entityId");

-- AddForeignKey
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Separation" ADD CONSTRAINT "Separation_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeStatusHistory" ADD CONSTRAINT "EmployeeStatusHistory_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_exitCaseId_fkey" FOREIGN KEY ("exitCaseId") REFERENCES "ExitCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_exitCaseId_fkey" FOREIGN KEY ("exitCaseId") REFERENCES "ExitCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompOffCredit" ADD CONSTRAINT "CompOffCredit_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompOffCredit" ADD CONSTRAINT "CompOffCredit_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompOffCredit" ADD CONSTRAINT "CompOffCredit_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Audit fixes: backfill and guards
UPDATE "Document" d SET "companyId" = e."companyId" FROM "Employee" e WHERE d."employeeId" = e."id" AND d."companyId" IS NULL;
ALTER TABLE "Document" ADD CONSTRAINT "Document_ownerKind_known" CHECK ("ownerKind" IN ('EMPLOYEE','CANDIDATE','CONTRACTOR'));
ALTER TABLE "Document" ADD CONSTRAINT "Document_employee_owner" CHECK ("ownerKind" <> 'EMPLOYEE' OR "employeeId" IS NOT NULL);
ALTER TABLE "LeaveType" ADD CONSTRAINT "LeaveType_accrualMode_known" CHECK ("accrualMode" IN ('ANNUAL','MONTHLY'));
ALTER TABLE "FineRecovery" ADD CONSTRAINT "FineRecovery_one_target" CHECK (("payslipId" IS NULL) <> ("exitCaseId" IS NULL));
CREATE UNIQUE INDEX "FineRecovery_case_exit_key" ON "FineRecovery"("caseId", "exitCaseId") WHERE "exitCaseId" IS NOT NULL;
ALTER TABLE "CompOffCredit" ADD CONSTRAINT "CompOffCredit_amounts" CHECK ("days" > 0 AND "usedDays" >= 0 AND "expiredDays" >= 0 AND "usedDays" + "expiredDays" <= "days");
