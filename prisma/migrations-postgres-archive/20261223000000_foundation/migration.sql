-- CreateEnum
CREATE TYPE "PlantKind" AS ENUM ('PLANT', 'OFFICE', 'WAREHOUSE', 'SITE');

-- CreateEnum
CREATE TYPE "PermissionScope" AS ENUM ('NONE', 'OWN', 'TEAM', 'PLANT', 'COMPANY');

-- CreateEnum
CREATE TYPE "ApproverType" AS ENUM ('REPORTING_MANAGER', 'SKIP_LEVEL_MANAGER', 'DEPARTMENT_HEAD', 'PLANT_HEAD', 'ROLE', 'USER');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "RuleStatus" AS ENUM ('DRAFT', 'REVIEWED', 'PUBLISHED', 'RETIRED');

-- CreateEnum
CREATE TYPE "SeparationType" AS ENUM ('RESIGNATION', 'TERMINATION', 'RETIREMENT', 'ABSCONDING', 'END_OF_CONTRACT', 'DEATH', 'MUTUAL');

-- CreateEnum
CREATE TYPE "SeparationStage" AS ENUM ('REQUESTED', 'NOTICE', 'RELIEVED', 'CLOSED', 'WITHDRAWN');

-- AlterTable
ALTER TABLE "Department" ADD COLUMN     "locationId" TEXT;

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "code" TEXT,
ADD COLUMN     "esiEmployerCode" TEXT,
ADD COLUMN     "factoryLicenceNo" TEXT,
ADD COLUMN     "factoryLicenceValidTo" DATE,
ADD COLUMN     "headEmployeeId" TEXT,
ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "kind" "PlantKind" NOT NULL DEFAULT 'PLANT',
ADD COLUMN     "lwfRegistrationNo" TEXT,
ADD COLUMN     "pfEstablishmentCode" TEXT,
ADD COLUMN     "ptRegistrationNo" TEXT,
ADD COLUMN     "state" TEXT;

-- AlterTable
ALTER TABLE "Employee" ADD COLUMN     "confirmedOn" DATE,
ADD COLUMN     "noticePeriodDays" INTEGER,
ADD COLUMN     "probationEndsOn" DATE;

-- AlterTable
ALTER TABLE "ShiftType" ADD COLUMN     "locationId" TEXT;

-- CreateTable
CREATE TABLE "UserPlantAccess" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserPlantAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RolePermission" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "permission" TEXT NOT NULL,
    "scope" "PermissionScope" NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalPolicy" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "minAmount" DECIMAL(14,2),
    "maxAmount" DECIMAL(14,2),
    "minDays" DECIMAL(7,2),
    "maxDays" DECIMAL(7,2),
    "locationId" TEXT,
    "departmentId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApprovalPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalPolicyStep" (
    "id" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "approverType" "ApproverType" NOT NULL,
    "role" "Role",
    "userId" TEXT,
    "slaHours" INTEGER,

    CONSTRAINT "ApprovalPolicyStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "requesterUserId" TEXT,
    "subjectEmployeeId" TEXT,
    "policyId" TEXT,
    "stepsJson" JSONB NOT NULL,
    "currentLevel" INTEGER NOT NULL DEFAULT 1,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(14,2),
    "days" DECIMAL(7,2),
    "locationId" TEXT,
    "dueAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalAction" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "onBehalfOf" TEXT,
    "decision" TEXT NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalDelegation" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "toUserId" TEXT NOT NULL,
    "module" TEXT,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalDelegation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StatutoryRule" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "payloadJson" JSONB NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "notes" TEXT,
    "status" "RuleStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "supersedesId" TEXT,
    "createdById" TEXT NOT NULL,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StatutoryRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Separation" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "type" "SeparationType" NOT NULL,
    "stage" "SeparationStage" NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT NOT NULL,
    "requestedOn" DATE NOT NULL,
    "noticeDays" INTEGER NOT NULL DEFAULT 0,
    "noticeStart" DATE,
    "expectedLastDay" DATE,
    "actualLastDay" DATE,
    "noticeWaivedDays" INTEGER NOT NULL DEFAULT 0,
    "absentSince" DATE,
    "stepsJson" JSONB,
    "approvalRequestId" TEXT,
    "createdById" TEXT NOT NULL,
    "decidedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Separation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeStatusHistory" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "fromStatus" "EmployeeStatus",
    "toStatus" "EmployeeStatus" NOT NULL,
    "lifecycle" TEXT NOT NULL,
    "effectiveOn" DATE NOT NULL,
    "reason" TEXT,
    "changedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserPlantAccess_locationId_idx" ON "UserPlantAccess"("locationId");

-- CreateIndex
CREATE UNIQUE INDEX "UserPlantAccess_userId_locationId_key" ON "UserPlantAccess"("userId", "locationId");

-- CreateIndex
CREATE UNIQUE INDEX "RolePermission_companyId_role_permission_key" ON "RolePermission"("companyId", "role", "permission");

-- CreateIndex
CREATE INDEX "ApprovalPolicy_companyId_module_isActive_idx" ON "ApprovalPolicy"("companyId", "module", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalPolicyStep_policyId_level_key" ON "ApprovalPolicyStep"("policyId", "level");

-- CreateIndex
CREATE INDEX "ApprovalRequest_companyId_status_idx" ON "ApprovalRequest"("companyId", "status");

-- CreateIndex
CREATE INDEX "ApprovalRequest_companyId_entityType_entityId_idx" ON "ApprovalRequest"("companyId", "entityType", "entityId");

-- CreateIndex
CREATE INDEX "ApprovalAction_requestId_idx" ON "ApprovalAction"("requestId");

-- CreateIndex
CREATE INDEX "ApprovalDelegation_companyId_fromUserId_idx" ON "ApprovalDelegation"("companyId", "fromUserId");

-- CreateIndex
CREATE INDEX "StatutoryRule_companyId_kind_state_status_effectiveFrom_idx" ON "StatutoryRule"("companyId", "kind", "state", "status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "Separation_companyId_stage_idx" ON "Separation"("companyId", "stage");

-- CreateIndex
CREATE INDEX "Separation_employeeId_idx" ON "Separation"("employeeId");

-- CreateIndex
CREATE INDEX "EmployeeStatusHistory_employeeId_createdAt_idx" ON "EmployeeStatusHistory"("employeeId", "createdAt");

-- AddForeignKey
ALTER TABLE "Department" ADD CONSTRAINT "Department_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftType" ADD CONSTRAINT "ShiftType_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserPlantAccess" ADD CONSTRAINT "UserPlantAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserPlantAccess" ADD CONSTRAINT "UserPlantAccess_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalPolicy" ADD CONSTRAINT "ApprovalPolicy_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalPolicyStep" ADD CONSTRAINT "ApprovalPolicyStep_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "ApprovalPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "ApprovalPolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalAction" ADD CONSTRAINT "ApprovalAction_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ApprovalRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalDelegation" ADD CONSTRAINT "ApprovalDelegation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatutoryRule" ADD CONSTRAINT "StatutoryRule_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Separation" ADD CONSTRAINT "Separation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Separation" ADD CONSTRAINT "Separation_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeStatusHistory" ADD CONSTRAINT "EmployeeStatusHistory_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeStatusHistory" ADD CONSTRAINT "EmployeeStatusHistory_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One open approval per business record.
CREATE UNIQUE INDEX "ApprovalRequest_one_pending" ON "ApprovalRequest"("companyId", "entityType", "entityId") WHERE status = 'PENDING';

-- One open separation per employee.
CREATE UNIQUE INDEX "Separation_one_open" ON "Separation"("employeeId") WHERE stage IN ('REQUESTED', 'NOTICE');

-- A published statutory rule is never edited in place: correct it by a new
-- version. Only retiring it (status -> RETIRED, effectiveTo) is allowed.
CREATE OR REPLACE FUNCTION hrms_statutory_rule_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'PUBLISHED' THEN
    IF NEW.status NOT IN ('PUBLISHED', 'RETIRED')
       OR NEW."payloadJson"::text <> OLD."payloadJson"::text
       OR NEW.kind <> OLD.kind
       OR NEW.state IS DISTINCT FROM OLD.state
       OR NEW."effectiveFrom" <> OLD."effectiveFrom"
       OR NEW."sourceRef" <> OLD."sourceRef" THEN
      RAISE EXCEPTION 'Published statutory rules are immutable; publish a new version' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED' THEN
    RAISE EXCEPTION 'A retired statutory rule cannot be reopened' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "StatutoryRule_immutable" BEFORE UPDATE ON "StatutoryRule"
  FOR EACH ROW EXECUTE FUNCTION hrms_statutory_rule_immutable();

CREATE OR REPLACE FUNCTION hrms_statutory_rule_no_delete() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('PUBLISHED', 'RETIRED') THEN
    RAISE EXCEPTION 'Published statutory rules cannot be deleted' USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "StatutoryRule_no_delete" BEFORE DELETE ON "StatutoryRule"
  FOR EACH ROW EXECUTE FUNCTION hrms_statutory_rule_no_delete();
