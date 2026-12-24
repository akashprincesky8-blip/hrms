-- Attendance lock covers overtime and hour extensions too (audit M5).
--
-- Migration 20261224010000_attendance_lock_guard made a LOCKED attendance
-- month read-only for AttendanceRecord, RegularizationRequest, LateAdjustment
-- and AttendanceCorrection. Overtime logs and hour-extension requests of the
-- same month could still be created, approved or changed afterwards, so the
-- payable overtime of a signed-off month could move under payroll.
--
-- The same guard function now protects "OvertimeLog" and
-- "HourExtensionRequest" (both carry companyId, employeeId and date). Its
-- exemptions are unchanged: payroll's own transaction (hrms.payroll_write =
-- 'on': marking overtime PAID, discarding a run) and foreign-key actions
-- (pg_trigger_depth() > 1, e.g. a company or payslip being deleted).
-- Additive only: no existing object is changed.

CREATE TRIGGER overtime_attendance_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "OvertimeLog"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
CREATE TRIGGER hour_extension_attendance_lock_guard BEFORE INSERT OR UPDATE OR DELETE ON "HourExtensionRequest"
  FOR EACH ROW EXECUTE FUNCTION hrms_attendance_lock_guard();
