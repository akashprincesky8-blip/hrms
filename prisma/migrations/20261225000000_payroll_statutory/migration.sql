-- CreateEnum
CREATE TYPE "IncrementKind" AS ENUM ('INCREMENT', 'PROMOTION', 'CORRECTION', 'RESTRUCTURE');

-- CreateEnum
CREATE TYPE "PayrollChangeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'APPLIED');

-- CreateEnum
CREATE TYPE "SalaryHoldStatus" AS ENUM ('PENDING', 'HELD', 'RELEASE_PENDING', 'RELEASED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "FilingKind" AS ENUM ('PF_ECR', 'ESI_RETURN', 'PT_RETURN', 'LWF_RETURN', 'TDS_24Q');

-- CreateEnum
CREATE TYPE "FilingStatus" AS ENUM ('GENERATED', 'FILED', 'PAID', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "TaxRegime" AS ENUM ('OLD', 'NEW');

-- CreateEnum
CREATE TYPE "DeclarationStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "Form16Status" AS ENUM ('DRAFT', 'RELEASED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "BenefitKind" AS ENUM ('GROUP_HEALTH', 'GROUP_TERM', 'PERSONAL_ACCIDENT', 'SUPERANNUATION', 'OTHER');

-- CreateEnum
CREATE TYPE "EnrolmentStatus" AS ENUM ('PENDING', 'ACTIVE', 'REJECTED', 'ENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CanteenSource" AS ENUM ('MANUAL', 'IMPORT', 'DEVICE');

-- AlterTable
ALTER TABLE "SalaryStructure" ADD COLUMN     "description" TEXT,
ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "SalaryIncrement" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "kind" "IncrementKind" NOT NULL DEFAULT 'INCREMENT',
    "effectiveFrom" DATE NOT NULL,
    "oldBasic" DECIMAL(12,2) NOT NULL,
    "newBasic" DECIMAL(12,2) NOT NULL,
    "oldStructureId" TEXT,
    "newStructureId" TEXT,
    "newDesignationId" TEXT,
    "percent" DECIMAL(7,2),
    "reason" TEXT NOT NULL,
    "sourceRef" TEXT,
    "status" "PayrollChangeStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "requestedById" TEXT NOT NULL,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalaryIncrement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalaryHold" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "payslipId" TEXT,
    "reason" TEXT NOT NULL,
    "status" "SalaryHoldStatus" NOT NULL DEFAULT 'PENDING',
    "holdApprovalId" TEXT,
    "releaseApprovalId" TEXT,
    "releaseReason" TEXT,
    "requestedById" TEXT NOT NULL,
    "releasedById" TEXT,
    "releasedAt" TIMESTAMP(3),
    "paymentRef" TEXT,
    "paidOn" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalaryHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeaveEncashment" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "context" TEXT NOT NULL DEFAULT 'IN_SERVICE',
    "fy" TEXT,
    "days" DECIMAL(6,2) NOT NULL,
    "ratePerDay" DECIMAL(12,2) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "basisJson" JSONB NOT NULL,
    "exitCaseId" TEXT,
    "payslipId" TEXT,
    "status" "PayrollChangeStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaveEncashment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StatutoryFiling" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" "FilingKind" NOT NULL,
    "period" TEXT NOT NULL,
    "state" TEXT,
    "locationId" TEXT,
    "payrollRunId" TEXT,
    "fileName" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "totalsJson" JSONB NOT NULL,
    "status" "FilingStatus" NOT NULL DEFAULT 'GENERATED',
    "challanRef" TEXT,
    "challanDate" DATE,
    "amountPaid" DECIMAL(14,2),
    "notes" TEXT,
    "generatedById" TEXT NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "filedById" TEXT,
    "filedAt" TIMESTAMP(3),

    CONSTRAINT "StatutoryFiling_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaxDeclaration" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "fy" TEXT NOT NULL,
    "regime" "TaxRegime" NOT NULL DEFAULT 'NEW',
    "status" "DeclarationStatus" NOT NULL DEFAULT 'DRAFT',
    "itemsJson" JSONB NOT NULL,
    "previousEmployerJson" JSONB,
    "declaredTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "verifiedTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "submittedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaxDeclaration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Form16" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "fy" TEXT NOT NULL,
    "partADocumentId" TEXT,
    "partAUploadedAt" TIMESTAMP(3),
    "certificateNo" TEXT,
    "partBJson" JSONB,
    "partBGeneratedAt" TIMESTAMP(3),
    "status" "Form16Status" NOT NULL DEFAULT 'DRAFT',
    "approvalRequestId" TEXT,
    "releasedById" TEXT,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Form16_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BenefitPlan" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "BenefitKind" NOT NULL,
    "provider" TEXT,
    "policyNumber" TEXT,
    "sumInsured" DECIMAL(14,2),
    "employeeMonthly" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "employerMonthly" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "coverFrom" DATE NOT NULL,
    "coverTo" DATE,
    "deductViaPayroll" BOOLEAN NOT NULL DEFAULT true,
    "maxDependants" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BenefitPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BenefitEnrolment" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "status" "EnrolmentStatus" NOT NULL DEFAULT 'PENDING',
    "startsOn" DATE NOT NULL,
    "endsOn" DATE,
    "dependantsJson" JSONB,
    "employeeMonthly" DECIMAL(12,2) NOT NULL,
    "employerMonthly" DECIMAL(12,2) NOT NULL,
    "approvalRequestId" TEXT,
    "requestedById" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BenefitEnrolment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CanteenMeal" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "locationId" TEXT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "employeeRate" DECIMAL(10,2) NOT NULL,
    "employerSubsidy" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "status" "PayrollChangeStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CanteenMeal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CanteenConsumption" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "mealId" TEXT NOT NULL,
    "mealCode" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "rate" DECIMAL(10,2) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "source" "CanteenSource" NOT NULL DEFAULT 'MANUAL',
    "payslipId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CanteenConsumption_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SalaryIncrement_companyId_status_idx" ON "SalaryIncrement"("companyId", "status");

-- CreateIndex
CREATE INDEX "SalaryIncrement_employeeId_effectiveFrom_idx" ON "SalaryIncrement"("employeeId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "SalaryHold_companyId_month_idx" ON "SalaryHold"("companyId", "month");

-- CreateIndex
CREATE INDEX "SalaryHold_employeeId_status_idx" ON "SalaryHold"("employeeId", "status");

-- CreateIndex
CREATE INDEX "LeaveEncashment_companyId_status_idx" ON "LeaveEncashment"("companyId", "status");

-- CreateIndex
CREATE INDEX "LeaveEncashment_employeeId_status_idx" ON "LeaveEncashment"("employeeId", "status");

-- CreateIndex
CREATE INDEX "StatutoryFiling_companyId_kind_period_idx" ON "StatutoryFiling"("companyId", "kind", "period");

-- CreateIndex
CREATE INDEX "TaxDeclaration_companyId_fy_status_idx" ON "TaxDeclaration"("companyId", "fy", "status");

-- CreateIndex
CREATE UNIQUE INDEX "TaxDeclaration_employeeId_fy_key" ON "TaxDeclaration"("employeeId", "fy");

-- CreateIndex
CREATE INDEX "Form16_companyId_fy_idx" ON "Form16"("companyId", "fy");

-- CreateIndex
CREATE UNIQUE INDEX "Form16_employeeId_fy_key" ON "Form16"("employeeId", "fy");

-- CreateIndex
CREATE UNIQUE INDEX "BenefitPlan_companyId_name_key" ON "BenefitPlan"("companyId", "name");

-- CreateIndex
CREATE INDEX "BenefitEnrolment_companyId_status_idx" ON "BenefitEnrolment"("companyId", "status");

-- CreateIndex
CREATE INDEX "BenefitEnrolment_employeeId_status_idx" ON "BenefitEnrolment"("employeeId", "status");

-- CreateIndex
CREATE INDEX "CanteenMeal_companyId_code_effectiveFrom_idx" ON "CanteenMeal"("companyId", "code", "effectiveFrom");

-- CreateIndex
CREATE INDEX "CanteenConsumption_companyId_date_idx" ON "CanteenConsumption"("companyId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "CanteenConsumption_employeeId_date_mealCode_key" ON "CanteenConsumption"("employeeId", "date", "mealCode");

-- AddForeignKey
ALTER TABLE "SalaryIncrement" ADD CONSTRAINT "SalaryIncrement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalaryIncrement" ADD CONSTRAINT "SalaryIncrement_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalaryHold" ADD CONSTRAINT "SalaryHold_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalaryHold" ADD CONSTRAINT "SalaryHold_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalaryHold" ADD CONSTRAINT "SalaryHold_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_exitCaseId_fkey" FOREIGN KEY ("exitCaseId") REFERENCES "ExitCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatutoryFiling" ADD CONSTRAINT "StatutoryFiling_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatutoryFiling" ADD CONSTRAINT "StatutoryFiling_payrollRunId_fkey" FOREIGN KEY ("payrollRunId") REFERENCES "PayrollRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaxDeclaration" ADD CONSTRAINT "TaxDeclaration_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaxDeclaration" ADD CONSTRAINT "TaxDeclaration_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Form16" ADD CONSTRAINT "Form16_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Form16" ADD CONSTRAINT "Form16_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BenefitPlan" ADD CONSTRAINT "BenefitPlan_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BenefitEnrolment" ADD CONSTRAINT "BenefitEnrolment_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BenefitEnrolment" ADD CONSTRAINT "BenefitEnrolment_planId_fkey" FOREIGN KEY ("planId") REFERENCES "BenefitPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BenefitEnrolment" ADD CONSTRAINT "BenefitEnrolment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenMeal" ADD CONSTRAINT "CanteenMeal_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenMeal" ADD CONSTRAINT "CanteenMeal_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_mealId_fkey" FOREIGN KEY ("mealId") REFERENCES "CanteenMeal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- One open increment per employee and effective date.
CREATE UNIQUE INDEX "SalaryIncrement_one_open" ON "SalaryIncrement"("employeeId", "effectiveFrom") WHERE "status" IN ('PENDING', 'APPROVED');

-- One live hold per employee and month.
CREATE UNIQUE INDEX "SalaryHold_one_live" ON "SalaryHold"("employeeId", "month") WHERE "status" IN ('PENDING', 'HELD', 'RELEASE_PENDING');

-- One live enrolment per employee and plan.
CREATE UNIQUE INDEX "BenefitEnrolment_one_live" ON "BenefitEnrolment"("planId", "employeeId") WHERE "status" IN ('PENDING', 'ACTIVE');

-- One current (not superseded) filing per kind, period and state.
CREATE UNIQUE INDEX "StatutoryFiling_one_current" ON "StatutoryFiling"("companyId", "kind", "period", COALESCE("state", '')) WHERE "status" <> 'SUPERSEDED';

-- Money columns stay non-negative.
ALTER TABLE "LeaveEncashment" ADD CONSTRAINT "LeaveEncashment_amount_nonneg" CHECK ("days" > 0 AND "ratePerDay" >= 0 AND "amount" >= 0);
ALTER TABLE "CanteenConsumption" ADD CONSTRAINT "CanteenConsumption_amount_nonneg" CHECK ("quantity" > 0 AND "rate" >= 0 AND "amount" >= 0);
ALTER TABLE "SalaryIncrement" ADD CONSTRAINT "SalaryIncrement_basic_nonneg" CHECK ("oldBasic" >= 0 AND "newBasic" >= 0);
