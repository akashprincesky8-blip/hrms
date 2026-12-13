-- Align foreign keys with schema.prisma: the hand-written migrations created
-- them without ON UPDATE CASCADE (Prisma's default). Delete behaviour is
-- unchanged. Generated with `prisma migrate diff` and reviewed.
ALTER TABLE "Announcement" DROP CONSTRAINT "Announcement_companyId_fkey";

ALTER TABLE "Announcement" DROP CONSTRAINT "Announcement_departmentId_fkey";

ALTER TABLE "AssetAssignment" DROP CONSTRAINT "AssetAssignment_assetId_fkey";

ALTER TABLE "AssetAssignment" DROP CONSTRAINT "AssetAssignment_employeeId_fkey";

ALTER TABLE "AttendanceRecord" DROP CONSTRAINT "AttendanceRecord_companyId_fkey";

ALTER TABLE "AttendanceRecord" DROP CONSTRAINT "AttendanceRecord_employeeId_fkey";

ALTER TABLE "AttendanceRecord" DROP CONSTRAINT "AttendanceRecord_shiftTypeId_fkey";

ALTER TABLE "AuditLog" DROP CONSTRAINT "AuditLog_companyId_fkey";

ALTER TABLE "Client" DROP CONSTRAINT "Client_companyId_fkey";

ALTER TABLE "Company" DROP CONSTRAINT "Company_createdByPlatformAdminId_fkey";

ALTER TABLE "Company" DROP CONSTRAINT "Company_platformPlanId_fkey";

ALTER TABLE "CompanySettings" DROP CONSTRAINT "CompanySettings_companyId_fkey";

ALTER TABLE "Contractor" DROP CONSTRAINT "Contractor_companyId_fkey";

ALTER TABLE "Department" DROP CONSTRAINT "Department_companyId_fkey";

ALTER TABLE "Department" DROP CONSTRAINT "Department_parentDepartmentId_fkey";

ALTER TABLE "Designation" DROP CONSTRAINT "Designation_companyId_fkey";

ALTER TABLE "Document" DROP CONSTRAINT "Document_employeeId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_companyId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_defaultShiftId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_departmentId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_designationId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_locationId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_managerId_fkey";

ALTER TABLE "Employee" DROP CONSTRAINT "Employee_userId_fkey";

ALTER TABLE "EmployeeSalary" DROP CONSTRAINT "EmployeeSalary_employeeId_fkey";

ALTER TABLE "EmployeeSalary" DROP CONSTRAINT "EmployeeSalary_structureId_fkey";

ALTER TABLE "EmployeeSkill" DROP CONSTRAINT "EmployeeSkill_employeeId_fkey";

ALTER TABLE "EmployeeSkill" DROP CONSTRAINT "EmployeeSkill_skillId_fkey";

ALTER TABLE "ExpenseClaim" DROP CONSTRAINT "ExpenseClaim_employeeId_fkey";

ALTER TABLE "Holiday" DROP CONSTRAINT "Holiday_companyId_fkey";

ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_clientId_fkey";

ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_companyId_fkey";

ALTER TABLE "InvoiceLine" DROP CONSTRAINT "InvoiceLine_invoiceId_fkey";

ALTER TABLE "InvoiceReconciliation" DROP CONSTRAINT "InvoiceReconciliation_payslipId_fkey";

ALTER TABLE "InvoiceReconciliation" DROP CONSTRAINT "InvoiceReconciliation_workerId_fkey";

ALTER TABLE "JobApplication" DROP CONSTRAINT "JobApplication_openingId_fkey";

ALTER TABLE "JobOpening" DROP CONSTRAINT "JobOpening_companyId_fkey";

ALTER TABLE "LeaveBalance" DROP CONSTRAINT "LeaveBalance_employeeId_fkey";

ALTER TABLE "LeaveBalance" DROP CONSTRAINT "LeaveBalance_leaveTypeId_fkey";

ALTER TABLE "LeaveRequest" DROP CONSTRAINT "LeaveRequest_employeeId_fkey";

ALTER TABLE "LeaveRequest" DROP CONSTRAINT "LeaveRequest_leaveTypeId_fkey";

ALTER TABLE "LeaveRequest" DROP CONSTRAINT "LeaveRequest_reviewerId_fkey";

ALTER TABLE "LeaveType" DROP CONSTRAINT "LeaveType_companyId_fkey";

ALTER TABLE "Location" DROP CONSTRAINT "Location_companyId_fkey";

ALTER TABLE "Notification" DROP CONSTRAINT "Notification_userId_fkey";

ALTER TABLE "OvertimeLog" DROP CONSTRAINT "OvertimeLog_companyId_fkey";

ALTER TABLE "OvertimeLog" DROP CONSTRAINT "OvertimeLog_employeeId_fkey";

ALTER TABLE "OvertimeLog" DROP CONSTRAINT "OvertimeLog_payslipId_fkey";

ALTER TABLE "OvertimeLog" DROP CONSTRAINT "OvertimeLog_shiftTypeId_fkey";

ALTER TABLE "PPEIssue" DROP CONSTRAINT "PPEIssue_employeeId_fkey";

ALTER TABLE "PayrollRun" DROP CONSTRAINT "PayrollRun_companyId_fkey";

ALTER TABLE "Payslip" DROP CONSTRAINT "Payslip_employeeId_fkey";

ALTER TABLE "Payslip" DROP CONSTRAINT "Payslip_payrollRunId_fkey";

ALTER TABLE "PlatformAuditLog" DROP CONSTRAINT "PlatformAuditLog_adminId_fkey";

ALTER TABLE "RegularizationRequest" DROP CONSTRAINT "RegularizationRequest_employeeId_fkey";

ALTER TABLE "SafetyIncident" DROP CONSTRAINT "SafetyIncident_companyId_fkey";

ALTER TABLE "SafetyIncident" DROP CONSTRAINT "SafetyIncident_employeeId_fkey";

ALTER TABLE "SafetyIncident" DROP CONSTRAINT "SafetyIncident_locationId_fkey";

ALTER TABLE "SalaryStructure" DROP CONSTRAINT "SalaryStructure_companyId_fkey";

ALTER TABLE "ShiftAssignment" DROP CONSTRAINT "ShiftAssignment_employeeId_fkey";

ALTER TABLE "ShiftAssignment" DROP CONSTRAINT "ShiftAssignment_shiftTypeId_fkey";

ALTER TABLE "ShiftSwapRequest" DROP CONSTRAINT "ShiftSwapRequest_assignmentId_fkey";

ALTER TABLE "ShiftSwapRequest" DROP CONSTRAINT "ShiftSwapRequest_requesterId_fkey";

ALTER TABLE "ShiftSwapRequest" DROP CONSTRAINT "ShiftSwapRequest_targetId_fkey";

ALTER TABLE "ShiftType" DROP CONSTRAINT "ShiftType_companyId_fkey";

ALTER TABLE "Skill" DROP CONSTRAINT "Skill_companyId_fkey";

ALTER TABLE "TallySyncLog" DROP CONSTRAINT "TallySyncLog_companyId_fkey";

ALTER TABLE "TrainingAssignment" DROP CONSTRAINT "TrainingAssignment_employeeId_fkey";

ALTER TABLE "TrainingAssignment" DROP CONSTRAINT "TrainingAssignment_programId_fkey";

ALTER TABLE "TrainingProgram" DROP CONSTRAINT "TrainingProgram_companyId_fkey";

ALTER TABLE "User" DROP CONSTRAINT "User_companyId_fkey";

ALTER TABLE "Company" ADD CONSTRAINT "Company_createdByPlatformAdminId_fkey" FOREIGN KEY ("createdByPlatformAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Company" ADD CONSTRAINT "Company_platformPlanId_fkey" FOREIGN KEY ("platformPlanId") REFERENCES "PlatformPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PlatformAuditLog" ADD CONSTRAINT "PlatformAuditLog_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "PlatformAdmin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CompanySettings" ADD CONSTRAINT "CompanySettings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "User" ADD CONSTRAINT "User_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Department" ADD CONSTRAINT "Department_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Department" ADD CONSTRAINT "Department_parentDepartmentId_fkey" FOREIGN KEY ("parentDepartmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Designation" ADD CONSTRAINT "Designation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Location" ADD CONSTRAINT "Location_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "Designation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Employee" ADD CONSTRAINT "Employee_defaultShiftId_fkey" FOREIGN KEY ("defaultShiftId") REFERENCES "ShiftType"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ShiftType" ADD CONSTRAINT "ShiftType_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "ShiftAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "RegularizationRequest" ADD CONSTRAINT "RegularizationRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Holiday" ADD CONSTRAINT "Holiday_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "LeaveType" ADD CONSTRAINT "LeaveType_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SalaryStructure" ADD CONSTRAINT "SalaryStructure_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EmployeeSalary" ADD CONSTRAINT "EmployeeSalary_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EmployeeSalary" ADD CONSTRAINT "EmployeeSalary_structureId_fkey" FOREIGN KEY ("structureId") REFERENCES "SalaryStructure"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PayrollRun" ADD CONSTRAINT "PayrollRun_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_payrollRunId_fkey" FOREIGN KEY ("payrollRunId") REFERENCES "PayrollRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "JobOpening" ADD CONSTRAINT "JobOpening_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "JobApplication" ADD CONSTRAINT "JobApplication_openingId_fkey" FOREIGN KEY ("openingId") REFERENCES "JobOpening"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Skill" ADD CONSTRAINT "Skill_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EmployeeSkill" ADD CONSTRAINT "EmployeeSkill_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EmployeeSkill" ADD CONSTRAINT "EmployeeSkill_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TrainingProgram" ADD CONSTRAINT "TrainingProgram_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TrainingAssignment" ADD CONSTRAINT "TrainingAssignment_programId_fkey" FOREIGN KEY ("programId") REFERENCES "TrainingProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TrainingAssignment" ADD CONSTRAINT "TrainingAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ExpenseClaim" ADD CONSTRAINT "ExpenseClaim_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Contractor" ADD CONSTRAINT "Contractor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PPEIssue" ADD CONSTRAINT "PPEIssue_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Announcement" ADD CONSTRAINT "Announcement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Announcement" ADD CONSTRAINT "Announcement_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Document" ADD CONSTRAINT "Document_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Client" ADD CONSTRAINT "Client_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TallySyncLog" ADD CONSTRAINT "TallySyncLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

