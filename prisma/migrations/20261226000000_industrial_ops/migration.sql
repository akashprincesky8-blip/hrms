-- CreateEnum
CREATE TYPE "RequisitionReason" AS ENUM ('REPLACEMENT', 'NEW_POSITION', 'EXPANSION', 'TEMPORARY', 'OTHER');

-- CreateEnum
CREATE TYPE "RequisitionStatus" AS ENUM ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'FILLED', 'CLOSED');

-- CreateEnum
CREATE TYPE "InterviewResult" AS ENUM ('PENDING', 'PASS', 'FAIL', 'HOLD', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'SENT', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED', 'CONVERTED');

-- CreateEnum
CREATE TYPE "CycleStatus" AS ENUM ('DRAFT', 'OPEN', 'REVIEW', 'CALIBRATION', 'CLOSED');

-- CreateEnum
CREATE TYPE "AssetRecoveryStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'RECOVERED', 'WAIVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DisciplinaryStatus" AS ENUM ('OPEN', 'SHOW_CAUSE', 'ENQUIRY', 'DECISION_PENDING', 'DECIDED', 'APPEALED', 'CLOSED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "DisciplinaryAction" AS ENUM ('NONE', 'VERBAL_WARNING', 'WRITTEN_WARNING', 'FINE', 'SUSPENSION', 'DEMOTION', 'TERMINATION');

-- CreateEnum
CREATE TYPE "GatePassStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'EXPIRED');

-- AlterTable
ALTER TABLE "CompanySettings" ADD COLUMN     "alertPolicyJson" JSONB,
ADD COLUMN     "assetPolicyJson" JSONB;

-- AlterTable
ALTER TABLE "JobOpening" ADD COLUMN     "closesOn" DATE,
ADD COLUMN     "designationId" TEXT,
ADD COLUMN     "locationId" TEXT,
ADD COLUMN     "requisitionId" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "JobApplication" ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "currentCtc" DECIMAL(14,2),
ADD COLUMN     "employeeId" TEXT,
ADD COLUMN     "expectedCtc" DECIMAL(14,2),
ADD COLUMN     "noticeDays" INTEGER,
ADD COLUMN     "rejectReason" TEXT,
ADD COLUMN     "resumeDocumentId" TEXT,
ADD COLUMN     "source" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "Goal" ADD COLUMN     "appraisalId" TEXT,
ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "cycleId" TEXT,
ADD COLUMN     "managerScore" DECIMAL(5,2),
ADD COLUMN     "selfScore" DECIMAL(5,2),
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "Appraisal" ADD COLUMN     "approvalRequestId" TEXT,
ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "competencyScore" DECIMAL(5,2),
ADD COLUMN     "cycleId" TEXT,
ADD COLUMN     "goalScore" DECIMAL(5,2),
ADD COLUMN     "incrementId" TEXT,
ADD COLUMN     "managerUserId" TEXT,
ADD COLUMN     "recommendedIncrementPct" DECIMAL(6,2),
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "scoreJson" JSONB,
ADD COLUMN     "submittedAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "TrainingProgram" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "locationId" TEXT,
ADD COLUMN     "provider" TEXT,
ADD COLUMN     "skillId" TEXT,
ADD COLUMN     "validityMonths" INTEGER;

-- AlterTable
ALTER TABLE "TrainingAssignment" ADD COLUMN     "approvalRequestId" TEXT,
ADD COLUMN     "attended" BOOLEAN,
ADD COLUMN     "nominatedById" TEXT,
ADD COLUMN     "sessionId" TEXT,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'ASSIGNED',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "Asset" ADD COLUMN     "assetTag" TEXT,
ADD COLUMN     "condition" TEXT,
ADD COLUMN     "depreciationMethod" TEXT NOT NULL DEFAULT 'NONE',
ADD COLUMN     "locationId" TEXT,
ADD COLUMN     "purchaseCost" DECIMAL(12,2),
ADD COLUMN     "salvageValue" DECIMAL(12,2),
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'IN_STOCK',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "usefulLifeMonths" INTEGER;

-- AlterTable
ALTER TABLE "AssetAssignment" ADD COLUMN     "acknowledgedAt" TIMESTAMP(3),
ADD COLUMN     "conditionAtIssue" TEXT,
ADD COLUMN     "conditionAtReturn" TEXT,
ADD COLUMN     "dueBackOn" DATE,
ADD COLUMN     "issuedById" TEXT,
ADD COLUMN     "returnAcceptedById" TEXT;

-- CreateTable
CREATE TABLE "JobRequisition" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "departmentId" TEXT,
    "designationId" TEXT,
    "locationId" TEXT,
    "employmentType" "EmploymentType" NOT NULL DEFAULT 'PERMANENT',
    "headcount" INTEGER NOT NULL DEFAULT 1,
    "reason" "RequisitionReason" NOT NULL,
    "reasonNote" TEXT NOT NULL,
    "replacesEmployeeId" TEXT,
    "budgetMonthlyMin" DECIMAL(12,2),
    "budgetMonthlyMax" DECIMAL(12,2),
    "neededBy" DATE,
    "status" "RequisitionStatus" NOT NULL DEFAULT 'DRAFT',
    "approvalRequestId" TEXT,
    "requestedById" TEXT NOT NULL,
    "filledCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobRequisition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Interview" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "mode" TEXT NOT NULL DEFAULT 'IN_PERSON',
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "interviewerUserId" TEXT,
    "rating" INTEGER,
    "feedback" TEXT,
    "result" "InterviewResult" NOT NULL DEFAULT 'PENDING',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Interview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Offer" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "designationId" TEXT,
    "departmentId" TEXT,
    "locationId" TEXT,
    "structureId" TEXT,
    "basicMonthly" DECIMAL(12,2) NOT NULL,
    "ctcAnnual" DECIMAL(14,2) NOT NULL,
    "joiningDate" DATE NOT NULL,
    "expiresOn" DATE NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'DRAFT',
    "approvalRequestId" TEXT,
    "letterId" TEXT,
    "employeeId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "declineReason" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Offer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppraisalCycle" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "periodFrom" DATE NOT NULL,
    "periodTo" DATE NOT NULL,
    "status" "CycleStatus" NOT NULL DEFAULT 'DRAFT',
    "weightageJson" JSONB NOT NULL,
    "slabsJson" JSONB NOT NULL,
    "selfReviewDue" DATE,
    "managerReviewDue" DATE,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppraisalCycle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainingCertificate" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "assignmentId" TEXT,
    "sessionId" TEXT,
    "certificateNo" TEXT,
    "certifiedOn" DATE NOT NULL,
    "expiresOn" DATE,
    "score" DECIMAL(5,2),
    "documentId" TEXT,
    "issuedById" TEXT NOT NULL,
    "supersededAt" TIMESTAMP(3),
    "alertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrainingCertificate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrainingSession" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "locationId" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "venue" TEXT,
    "trainer" TEXT,
    "capacity" INTEGER NOT NULL DEFAULT 30,
    "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrainingSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssetRecovery" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "assignmentId" TEXT,
    "employeeId" TEXT NOT NULL,
    "exitCaseId" TEXT,
    "reason" TEXT NOT NULL,
    "serviceMonths" INTEGER NOT NULL,
    "bookValue" DECIMAL(12,2) NOT NULL,
    "conditionFactor" DECIMAL(5,2) NOT NULL,
    "proposedAmount" DECIMAL(12,2) NOT NULL,
    "approvedAmount" DECIMAL(12,2),
    "workingJson" JSONB NOT NULL,
    "note" TEXT,
    "status" "AssetRecoveryStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssetRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisciplinaryCase" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "caseNo" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'MINOR',
    "incidentDate" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "witnessesJson" JSONB,
    "status" "DisciplinaryStatus" NOT NULL DEFAULT 'OPEN',
    "proposedAction" "DisciplinaryAction",
    "action" "DisciplinaryAction",
    "actionFrom" DATE,
    "actionTo" DATE,
    "fineAmount" DECIMAL(10,2),
    "decisionNote" TEXT,
    "approvalRequestId" TEXT,
    "createdById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DisciplinaryCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisciplinaryEvent" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "on" DATE NOT NULL,
    "note" TEXT,
    "letterId" TEXT,
    "documentId" TEXT,
    "byUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DisciplinaryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisciplinaryAppeal" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "filedOn" DATE NOT NULL,
    "grounds" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decision" TEXT,
    "newAction" "DisciplinaryAction",
    "decidedById" TEXT,
    "decidedOn" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DisciplinaryAppeal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LetterTemplate" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LetterTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IssuedLetter" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "templateId" TEXT,
    "kind" TEXT NOT NULL,
    "refNo" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "employeeId" TEXT,
    "recipient" TEXT,
    "entityType" TEXT,
    "entityId" TEXT,
    "issuedOn" DATE NOT NULL,
    "issuedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IssuedLetter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Visitor" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "organisation" TEXT,
    "idType" TEXT,
    "idNumberLast4" TEXT,
    "photoDocumentId" TEXT,
    "blacklisted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Visitor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VisitorPass" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "hostEmployeeId" TEXT NOT NULL,
    "passNo" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "expectedAt" TIMESTAMP(3) NOT NULL,
    "validTo" TIMESTAMP(3) NOT NULL,
    "status" "GatePassStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "safetyBriefed" BOOLEAN NOT NULL DEFAULT false,
    "itemsJson" JSONB,
    "checkInAt" TIMESTAMP(3),
    "checkOutAt" TIMESTAMP(3),
    "checkedInById" TEXT,
    "checkedOutById" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VisitorPass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VehiclePass" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "passNo" TEXT NOT NULL,
    "vehicleNo" TEXT NOT NULL,
    "vehicleType" TEXT NOT NULL,
    "driverName" TEXT NOT NULL,
    "driverPhone" TEXT,
    "transporter" TEXT,
    "purpose" TEXT NOT NULL,
    "materialJson" JSONB,
    "expectedAt" TIMESTAMP(3) NOT NULL,
    "status" "GatePassStatus" NOT NULL DEFAULT 'PENDING',
    "approvalRequestId" TEXT,
    "inAt" TIMESTAMP(3),
    "outAt" TIMESTAMP(3),
    "inWeightKg" DECIMAL(12,2),
    "outWeightKg" DECIMAL(12,2),
    "checkedInById" TEXT,
    "checkedOutById" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VehiclePass_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractorLicence" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "contractorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "locationId" TEXT,
    "issuedOn" DATE,
    "validTo" DATE,
    "maxWorkers" INTEGER,
    "documentId" TEXT,
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "alertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContractorLicence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractorChallan" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "contractorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "workerCount" INTEGER NOT NULL,
    "challanRef" TEXT NOT NULL,
    "paidOn" DATE NOT NULL,
    "documentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "remarks" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContractorChallan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JobRequisition_companyId_status_idx" ON "JobRequisition"("companyId", "status");

-- CreateIndex
CREATE INDEX "Interview_applicationId_idx" ON "Interview"("applicationId");

-- CreateIndex
CREATE INDEX "Interview_companyId_scheduledAt_idx" ON "Interview"("companyId", "scheduledAt");

-- CreateIndex
CREATE INDEX "Offer_companyId_status_idx" ON "Offer"("companyId", "status");

-- CreateIndex
CREATE INDEX "Offer_applicationId_idx" ON "Offer"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "AppraisalCycle_companyId_name_key" ON "AppraisalCycle"("companyId", "name");

-- CreateIndex
CREATE INDEX "TrainingCertificate_companyId_expiresOn_idx" ON "TrainingCertificate"("companyId", "expiresOn");

-- CreateIndex
CREATE INDEX "TrainingCertificate_employeeId_programId_idx" ON "TrainingCertificate"("employeeId", "programId");

-- CreateIndex
CREATE INDEX "TrainingSession_companyId_startsAt_idx" ON "TrainingSession"("companyId", "startsAt");

-- CreateIndex
CREATE INDEX "AssetRecovery_companyId_status_idx" ON "AssetRecovery"("companyId", "status");

-- CreateIndex
CREATE INDEX "AssetRecovery_employeeId_status_idx" ON "AssetRecovery"("employeeId", "status");

-- CreateIndex
CREATE INDEX "DisciplinaryCase_employeeId_status_idx" ON "DisciplinaryCase"("employeeId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "DisciplinaryCase_companyId_caseNo_key" ON "DisciplinaryCase"("companyId", "caseNo");

-- CreateIndex
CREATE INDEX "DisciplinaryEvent_caseId_idx" ON "DisciplinaryEvent"("caseId");

-- CreateIndex
CREATE INDEX "DisciplinaryAppeal_caseId_idx" ON "DisciplinaryAppeal"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "LetterTemplate_companyId_kind_name_key" ON "LetterTemplate"("companyId", "kind", "name");

-- CreateIndex
CREATE INDEX "IssuedLetter_entityType_entityId_idx" ON "IssuedLetter"("entityType", "entityId");

-- CreateIndex
CREATE UNIQUE INDEX "IssuedLetter_companyId_refNo_key" ON "IssuedLetter"("companyId", "refNo");

-- CreateIndex
CREATE INDEX "Visitor_companyId_phone_idx" ON "Visitor"("companyId", "phone");

-- CreateIndex
CREATE INDEX "VisitorPass_companyId_locationId_status_idx" ON "VisitorPass"("companyId", "locationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VisitorPass_companyId_passNo_key" ON "VisitorPass"("companyId", "passNo");

-- CreateIndex
CREATE INDEX "VehiclePass_companyId_locationId_status_idx" ON "VehiclePass"("companyId", "locationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VehiclePass_companyId_passNo_key" ON "VehiclePass"("companyId", "passNo");

-- CreateIndex
CREATE INDEX "ContractorLicence_companyId_validTo_idx" ON "ContractorLicence"("companyId", "validTo");

-- CreateIndex
CREATE INDEX "ContractorLicence_contractorId_idx" ON "ContractorLicence"("contractorId");

-- CreateIndex
CREATE INDEX "ContractorChallan_companyId_month_idx" ON "ContractorChallan"("companyId", "month");

-- CreateIndex
CREATE UNIQUE INDEX "ContractorChallan_contractorId_kind_month_key" ON "ContractorChallan"("contractorId", "kind", "month");

-- AddForeignKey
ALTER TABLE "JobOpening" ADD CONSTRAINT "JobOpening_requisitionId_fkey" FOREIGN KEY ("requisitionId") REFERENCES "JobRequisition"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Interview" ADD CONSTRAINT "Interview_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Interview" ADD CONSTRAINT "Interview_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "JobApplication"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "JobApplication"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppraisalCycle" ADD CONSTRAINT "AppraisalCycle_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrainingCertificate" ADD CONSTRAINT "TrainingCertificate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrainingCertificate" ADD CONSTRAINT "TrainingCertificate_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrainingSession" ADD CONSTRAINT "TrainingSession_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetRecovery" ADD CONSTRAINT "AssetRecovery_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetRecovery" ADD CONSTRAINT "AssetRecovery_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisciplinaryCase" ADD CONSTRAINT "DisciplinaryCase_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisciplinaryCase" ADD CONSTRAINT "DisciplinaryCase_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisciplinaryEvent" ADD CONSTRAINT "DisciplinaryEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "DisciplinaryCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisciplinaryAppeal" ADD CONSTRAINT "DisciplinaryAppeal_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "DisciplinaryCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LetterTemplate" ADD CONSTRAINT "LetterTemplate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IssuedLetter" ADD CONSTRAINT "IssuedLetter_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IssuedLetter" ADD CONSTRAINT "IssuedLetter_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Visitor" ADD CONSTRAINT "Visitor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VisitorPass" ADD CONSTRAINT "VisitorPass_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VisitorPass" ADD CONSTRAINT "VisitorPass_visitorId_fkey" FOREIGN KEY ("visitorId") REFERENCES "Visitor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VehiclePass" ADD CONSTRAINT "VehiclePass_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractorLicence" ADD CONSTRAINT "ContractorLicence_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractorLicence" ADD CONSTRAINT "ContractorLicence_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "Contractor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractorChallan" ADD CONSTRAINT "ContractorChallan_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractorChallan" ADD CONSTRAINT "ContractorChallan_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "Contractor"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One appraisal per employee in a cycle.
CREATE UNIQUE INDEX "Appraisal_one_per_cycle" ON "Appraisal"("cycleId", "employeeId") WHERE "cycleId" IS NOT NULL;

-- One live offer per application.
CREATE UNIQUE INDEX "Offer_one_live" ON "Offer"("applicationId") WHERE "status" IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED');

-- One current certificate per employee and programme.
CREATE UNIQUE INDEX "TrainingCertificate_one_current" ON "TrainingCertificate"("employeeId", "programId") WHERE "supersededAt" IS NULL;

-- One open recovery per asset issue.
CREATE UNIQUE INDEX "AssetRecovery_one_open" ON "AssetRecovery"("assignmentId") WHERE "assignmentId" IS NOT NULL AND "status" IN ('PENDING', 'APPROVED');

-- One pending appeal per case.
CREATE UNIQUE INDEX "DisciplinaryAppeal_one_pending" ON "DisciplinaryAppeal"("caseId") WHERE "status" = 'PENDING';

-- Sanity checks.
ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_headcount_pos" CHECK ("headcount" > 0 AND "filledCount" >= 0 AND "filledCount" <= "headcount");
ALTER TABLE "AssetRecovery" ADD CONSTRAINT "AssetRecovery_amounts_nonneg" CHECK ("bookValue" >= 0 AND "proposedAmount" >= 0 AND ("approvedAmount" IS NULL OR "approvedAmount" >= 0) AND "conditionFactor" >= 0 AND "conditionFactor" <= 1);
ALTER TABLE "Offer" ADD CONSTRAINT "Offer_amounts_nonneg" CHECK ("basicMonthly" >= 0 AND "ctcAnnual" >= 0);
