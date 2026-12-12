-- "Stayed late after closing" requests: employee-raised, HR reviewed, feeding
-- the overtime ledger with a separate comp-off grant.
CREATE TABLE "HourExtensionRequest" (
 id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL REFERENCES "Company"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 "employeeId" TEXT NOT NULL REFERENCES "Employee"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 date DATE NOT NULL,"sessionEnd" TIMESTAMP(3) NOT NULL,"requestedAt" TIMESTAMP(3) NOT NULL,"requestedMinutes" INTEGER NOT NULL CHECK ("requestedMinutes">0),
 "approvedMinutes" INTEGER,"reason" TEXT NOT NULL,category "OvertimeType" NOT NULL DEFAULT 'WEEKDAY',"compOffMinutes" INTEGER NOT NULL DEFAULT 0,
 status "RequestStatus" NOT NULL DEFAULT 'PENDING',"reviewerId" TEXT,"reviewNote" TEXT,"reviewedAt" TIMESTAMP(3),
 "attendanceId" TEXT REFERENCES "AttendanceRecord"(id) ON DELETE CASCADE ON UPDATE CASCADE,"overtimeLogId" TEXT UNIQUE,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE("employeeId",date));
CREATE INDEX "HourExtensionRequest_company_status_idx" ON "HourExtensionRequest"("companyId",status);
CREATE TRIGGER hour_extension_period_guard BEFORE INSERT OR UPDATE OR DELETE ON "HourExtensionRequest" FOR EACH ROW EXECUTE FUNCTION hrms_guard_period_row();
