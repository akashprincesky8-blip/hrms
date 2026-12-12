ALTER TABLE "AttendanceRecord" ADD COLUMN "appliedGraceMinutes" INTEGER,
  ADD COLUMN "adjustedMinutes" INTEGER NOT NULL DEFAULT 0 CHECK ("adjustedMinutes" >= 0);
ALTER TABLE "RegularizationRequest" ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "OvertimeLog" ADD COLUMN "payableMinutes" INTEGER;
ALTER TABLE "PayrollRun" ADD COLUMN "approvedById" TEXT, ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "paidAt" TIMESTAMP(3), ADD COLUMN "paymentReference" TEXT;
CREATE UNIQUE INDEX "PayrollRun_companyId_paymentReference_key" ON "PayrollRun"("companyId", "paymentReference");
CREATE TABLE "SalaryRevision" (
  id TEXT PRIMARY KEY, "employeeId" TEXT NOT NULL REFERENCES "Employee"(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  "effectiveFrom" DATE NOT NULL, "basicAmount" DECIMAL(12,2) NOT NULL CHECK ("basicAmount" >= 0),
  "changedBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "SalaryRevision_employeeId_effectiveFrom_key" ON "SalaryRevision"("employeeId", "effectiveFrom");
CREATE TABLE "LateAdjustment" (
  id TEXT PRIMARY KEY, "employeeId" TEXT NOT NULL, date DATE NOT NULL,
  "requestedMinutes" INTEGER NOT NULL CHECK ("requestedMinutes" > 0),
  "approvedMinutes" INTEGER NOT NULL DEFAULT 0 CHECK ("approvedMinutes" BETWEEN 0 AND "requestedMinutes"),
  reason TEXT NOT NULL, status "RequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewerId" TEXT, "reviewNote" TEXT, "reviewedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("employeeId", date) REFERENCES "AttendanceRecord"("employeeId", date) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX late_pending_day ON "LateAdjustment"("employeeId",date) WHERE status='PENDING';
CREATE INDEX "LateAdjustment_employeeId_date_idx" ON "LateAdjustment"("employeeId",date);
CREATE TRIGGER late_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "LateAdjustment" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
