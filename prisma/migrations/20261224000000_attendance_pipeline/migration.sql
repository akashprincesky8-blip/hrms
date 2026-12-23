-- CreateEnum
CREATE TYPE "DeviceDirection" AS ENUM ('IN', 'OUT', 'BOTH');

-- CreateEnum
CREATE TYPE "DeviceType" AS ENUM ('FACE_KIOSK', 'BIOMETRIC_MACHINE', 'RFID_READER', 'PIN_TERMINAL');

-- CreateEnum
CREATE TYPE "PunchDirection" AS ENUM ('IN', 'OUT', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "PunchLogStatus" AS ENUM ('PENDING', 'PROCESSED', 'DUPLICATE', 'UNMATCHED', 'IGNORED', 'ERROR');

-- CreateEnum
CREATE TYPE "AttendancePeriodStatus" AS ENUM ('OPEN', 'HR_PREPARED', 'DEPT_VERIFIED', 'LOCK_REQUESTED', 'LOCKED');

-- AlterTable
ALTER TABLE "CompanySettings" ADD COLUMN     "attendanceLockRequired" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "duplicatePunchMinutes" INTEGER NOT NULL DEFAULT 2;

-- AlterTable
ALTER TABLE "ShiftSwapRequest" ADD COLUMN     "approvalRequestId" TEXT,
ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "date" DATE,
ADD COLUMN     "decidedAt" TIMESTAMP(3),
ADD COLUMN     "fromShiftTypeId" TEXT,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "toShiftTypeId" TEXT;

-- AlterTable
ALTER TABLE "PunchDevice" ADD COLUMN     "deviceType" "DeviceType" NOT NULL DEFAULT 'FACE_KIOSK',
ADD COLUMN     "direction" "DeviceDirection" NOT NULL DEFAULT 'BOTH',
ADD COLUMN     "heartbeatIntervalMin" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "ipAddress" TEXT,
ADD COLUMN     "lastHeartbeatAt" TIMESTAMP(3),
ADD COLUMN     "model" TEXT,
ADD COLUMN     "offlineAlertedAt" TIMESTAMP(3),
ADD COLUMN     "serialNo" TEXT,
ADD COLUMN     "vendor" TEXT;

-- CreateTable
CREATE TABLE "PunchLog" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "deviceId" TEXT,
    "employeeId" TEXT,
    "employeeCode" TEXT,
    "punchedAt" TIMESTAMP(3) NOT NULL,
    "direction" "PunchDirection" NOT NULL DEFAULT 'UNKNOWN',
    "source" "AttendanceSource" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" "PunchLogStatus" NOT NULL DEFAULT 'PENDING',
    "duplicateOfId" TEXT,
    "attendanceId" TEXT,
    "error" TEXT,
    "importBatch" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "PunchLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendancePeriod" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "locationId" TEXT,
    "status" "AttendancePeriodStatus" NOT NULL DEFAULT 'OPEN',
    "preparedById" TEXT,
    "preparedAt" TIMESTAMP(3),
    "verificationsJson" JSONB,
    "requestedById" TEXT,
    "requestedAt" TIMESTAMP(3),
    "approvalRequestId" TEXT,
    "lockedById" TEXT,
    "lockedAt" TIMESTAMP(3),
    "unlockCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttendancePeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendancePeriodEvent" (
    "id" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "departmentId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendancePeriodEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendanceCorrection" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "attendanceId" TEXT,
    "beforeJson" JSONB,
    "afterJson" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "correctedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftRotation" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "locationId" TEXT,
    "patternJson" JSONB NOT NULL,
    "cycleDays" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShiftRotation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RotationAssignment" (
    "id" TEXT NOT NULL,
    "rotationId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE,
    "offsetDays" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RotationAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlantHoliday" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "isPaid" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "PlantHoliday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PunchLog_companyId_employeeId_punchedAt_idx" ON "PunchLog"("companyId", "employeeId", "punchedAt");

-- CreateIndex
CREATE INDEX "PunchLog_companyId_status_punchedAt_idx" ON "PunchLog"("companyId", "status", "punchedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PunchLog_companyId_dedupeKey_key" ON "PunchLog"("companyId", "dedupeKey");

-- CreateIndex
CREATE INDEX "AttendancePeriod_companyId_month_idx" ON "AttendancePeriod"("companyId", "month");

-- CreateIndex
CREATE INDEX "AttendancePeriodEvent_periodId_createdAt_idx" ON "AttendancePeriodEvent"("periodId", "createdAt");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_companyId_date_idx" ON "AttendanceCorrection"("companyId", "date");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_employeeId_date_idx" ON "AttendanceCorrection"("employeeId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftRotation_companyId_name_key" ON "ShiftRotation"("companyId", "name");

-- CreateIndex
CREATE INDEX "RotationAssignment_employeeId_startDate_idx" ON "RotationAssignment"("employeeId", "startDate");

-- CreateIndex
CREATE INDEX "PlantHoliday_companyId_date_idx" ON "PlantHoliday"("companyId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "PlantHoliday_locationId_date_key" ON "PlantHoliday"("locationId", "date");

-- AddForeignKey
ALTER TABLE "PunchLog" ADD CONSTRAINT "PunchLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PunchLog" ADD CONSTRAINT "PunchLog_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "PunchDevice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PunchLog" ADD CONSTRAINT "PunchLog_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePeriod" ADD CONSTRAINT "AttendancePeriod_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePeriodEvent" ADD CONSTRAINT "AttendancePeriodEvent_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "AttendancePeriod"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftRotation" ADD CONSTRAINT "ShiftRotation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RotationAssignment" ADD CONSTRAINT "RotationAssignment_rotationId_fkey" FOREIGN KEY ("rotationId") REFERENCES "ShiftRotation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RotationAssignment" ADD CONSTRAINT "RotationAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlantHoliday" ADD CONSTRAINT "PlantHoliday_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlantHoliday" ADD CONSTRAINT "PlantHoliday_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One attendance period per company/month for the whole company, and one per plant.
CREATE UNIQUE INDEX "AttendancePeriod_company_month" ON "AttendancePeriod"("companyId", "month") WHERE "locationId" IS NULL;
CREATE UNIQUE INDEX "AttendancePeriod_plant_month" ON "AttendancePeriod"("companyId", "month", "locationId") WHERE "locationId" IS NOT NULL;

-- Raw punches are append-only: only processing fields may change.
CREATE OR REPLACE FUNCTION hrms_punch_log_append_only() RETURNS trigger AS $$
BEGIN
  -- Foreign-key actions (company removed, device or employee deleted) run
  -- inside the referential-integrity trigger, one level deeper; let those
  -- through. Direct deletes and edits (depth 1) stay blocked.
  IF pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Raw punch logs cannot be deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."companyId" <> OLD."companyId" OR NEW."punchedAt" <> OLD."punchedAt"
     OR NEW."deviceId" IS DISTINCT FROM OLD."deviceId" OR NEW."employeeCode" IS DISTINCT FROM OLD."employeeCode"
     OR NEW.direction <> OLD.direction OR NEW.source <> OLD.source OR NEW."dedupeKey" <> OLD."dedupeKey" THEN
    RAISE EXCEPTION 'Raw punch logs are append-only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "PunchLog_append_only" BEFORE UPDATE OR DELETE ON "PunchLog"
  FOR EACH ROW EXECUTE FUNCTION hrms_punch_log_append_only();
