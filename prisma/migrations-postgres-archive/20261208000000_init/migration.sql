-- Baseline migration for NupurHRMS.
-- Existing db-push installations: mark this baseline applied before migrate deploy.

CREATE TYPE "Role" AS ENUM ('ADMIN', 'HR', 'MANAGER', 'EMPLOYEE');
CREATE TYPE "EmploymentType" AS ENUM ('PERMANENT', 'CONTRACT', 'INTERN', 'TRAINEE');
CREATE TYPE "EmployeeStatus" AS ENUM ('ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED');
CREATE TYPE "Gender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'ON_LEAVE', 'WEEK_OFF', 'HOLIDAY');
CREATE TYPE "AttendanceSource" AS ENUM ('PWA', 'WEB', 'MOBILE_APP', 'BIOMETRIC', 'MANUAL');
CREATE TYPE "RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');
CREATE TYPE "OvertimeType" AS ENUM ('WEEKDAY', 'WEEK_OFF', 'HOLIDAY', 'NIGHT');
CREATE TYPE "OvertimeStatus" AS ENUM ('AUTO_DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAID');
CREATE TYPE "PayrollStatus" AS ENUM ('DRAFT', 'PROCESSING', 'COMPLETED', 'LOCKED');
CREATE TYPE "LeaveRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');
CREATE TYPE "DocumentType" AS ENUM ('OFFER_LETTER', 'APPOINTMENT_LETTER', 'ID_PROOF', 'CERTIFICATE', 'CONTRACT', 'OTHER');
CREATE TYPE "IncidentType" AS ENUM ('NEAR_MISS', 'INJURY', 'PROPERTY_DAMAGE', 'HAZARD');
CREATE TYPE "IncidentSeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
CREATE TYPE "AnnouncementAudience" AS ENUM ('ALL', 'DEPARTMENT', 'LOCATION');
CREATE TYPE "ClientType" AS ENUM ('CUSTOMER', 'VENDOR');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED');

CREATE TABLE "Company" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "legalName" TEXT,
  "country" TEXT NOT NULL DEFAULT 'IN',
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  "logoUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Company_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Company_code_key" UNIQUE ("code")
);
CREATE TABLE "CompanySettings" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "otRuleJson" JSONB NOT NULL,
  "lateRuleJson" JSONB NOT NULL,
  "payrollJson" JSONB NOT NULL,
  "weekOffDays" INTEGER NOT NULL DEFAULT 0,
  "billingJson" JSONB,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CompanySettings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CompanySettings_companyId_key" UNIQUE ("companyId")
);
CREATE TABLE "User" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "role" "Role" NOT NULL DEFAULT 'EMPLOYEE',
  "companyId" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "lastLoginAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "User_email_key" UNIQUE ("email")
);
CREATE TABLE "Department" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "headEmployeeId" TEXT,
  "parentDepartmentId" TEXT,
  CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Designation" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "level" INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Location" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT,
  "geoLat" DOUBLE PRECISION,
  "geoLng" DOUBLE PRECISION,
  "geoFenceRadiusM" INTEGER NOT NULL DEFAULT 200,
  CONSTRAINT "Location_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Employee" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeCode" TEXT NOT NULL,
  "userId" TEXT,
  "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT,
  "gender" "Gender",
  "dateOfBirth" TIMESTAMP(3),
  "dateOfJoining" TIMESTAMP(3) NOT NULL,
  "photoUrl" TEXT,
  "address" TEXT,
  "departmentId" TEXT,
  "designationId" TEXT,
  "locationId" TEXT,
  "managerId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'PERMANENT',
  "status" "EmployeeStatus" NOT NULL DEFAULT 'ACTIVE',
  "defaultShiftId" TEXT,
  "baseSalary" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "bankName" TEXT,
  "bankAccount" TEXT,
  "bankIfsc" TEXT,
  "panNumber" TEXT,
  "uanNumber" TEXT,
  "pfNumber" TEXT,
  "esiNumber" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Employee_userId_key" UNIQUE ("userId"),
  CONSTRAINT "Employee_email_key" UNIQUE ("email")
);
CREATE TABLE "ShiftType" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "graceMinutes" INTEGER NOT NULL DEFAULT 10,
  "breakMinutes" INTEGER NOT NULL DEFAULT 60,
  "isNightShift" BOOLEAN NOT NULL DEFAULT FALSE,
  "workingDays" INTEGER NOT NULL DEFAULT 6,
  "otMultiplier" DECIMAL(4,2) NOT NULL DEFAULT 1.5,
  "color" TEXT NOT NULL DEFAULT '#4F46E5',
  CONSTRAINT "ShiftType_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ShiftAssignment" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "shiftTypeId" TEXT NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE,
  "isRecurring" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ShiftAssignment_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ShiftSwapRequest" (
  "id" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "assignmentId" TEXT,
  "status" "RequestStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ShiftSwapRequest_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceRecord" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "shiftTypeId" TEXT,
  "checkInAt" TIMESTAMP(3),
  "checkOutAt" TIMESTAMP(3),
  "checkInGeoLat" DOUBLE PRECISION,
  "checkInGeoLng" DOUBLE PRECISION,
  "checkOutGeoLat" DOUBLE PRECISION,
  "checkOutGeoLng" DOUBLE PRECISION,
  "source" "AttendanceSource" NOT NULL DEFAULT 'PWA',
  "status" "AttendanceStatus" NOT NULL DEFAULT 'ABSENT',
  "lateMinutes" INTEGER NOT NULL DEFAULT 0,
  "earlyLeaveMinutes" INTEGER NOT NULL DEFAULT 0,
  "workedMinutes" INTEGER NOT NULL DEFAULT 0,
  "otMinutes" INTEGER NOT NULL DEFAULT 0,
  "isRegularized" BOOLEAN NOT NULL DEFAULT FALSE,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AttendanceRecord_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "RegularizationRequest" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "checkInAt" TIMESTAMP(3) NOT NULL,
  "checkOutAt" TIMESTAMP(3) NOT NULL,
  "reason" TEXT NOT NULL,
  "status" "RequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewerId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RegularizationRequest_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Holiday" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "region" TEXT,
  "isPaid" BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT "Holiday_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "OvertimeLog" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "shiftTypeId" TEXT,
  "otType" "OvertimeType" NOT NULL DEFAULT 'WEEKDAY',
  "plannedMinutes" INTEGER,
  "actualMinutes" INTEGER NOT NULL DEFAULT 0,
  "multiplier" DECIMAL(4,2) NOT NULL DEFAULT 1.5,
  "status" "OvertimeStatus" NOT NULL DEFAULT 'AUTO_DRAFT',
  "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "reason" TEXT,
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OvertimeLog_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "LeaveType" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "annualQuota" DECIMAL(5,1) NOT NULL DEFAULT 12,
  "accrualPerMonth" DECIMAL(5,1) NOT NULL DEFAULT 0,
  "isCarryForward" BOOLEAN NOT NULL DEFAULT FALSE,
  "maxCarryForward" DECIMAL(5,1) NOT NULL DEFAULT 0,
  "isEncashable" BOOLEAN NOT NULL DEFAULT FALSE,
  "requiresDocument" BOOLEAN NOT NULL DEFAULT FALSE,
  "isPaid" BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT "LeaveType_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "LeaveBalance" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "leaveTypeId" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "entitled" DECIMAL(5,1) NOT NULL DEFAULT 0,
  "used" DECIMAL(5,1) NOT NULL DEFAULT 0,
  "pending" DECIMAL(5,1) NOT NULL DEFAULT 0,
  "carriedForward" DECIMAL(5,1) NOT NULL DEFAULT 0,
  CONSTRAINT "LeaveBalance_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "LeaveRequest" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "leaveTypeId" TEXT NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE NOT NULL,
  "days" DECIMAL(5,1) NOT NULL,
  "isHalfDay" BOOLEAN NOT NULL DEFAULT FALSE,
  "reason" TEXT NOT NULL,
  "attachmentUrl" TEXT,
  "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewerId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SalaryStructure" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "componentsJson" JSONB NOT NULL,
  "isDefault" BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT "SalaryStructure_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "EmployeeSalary" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "structureId" TEXT NOT NULL,
  "basicAmount" DECIMAL(12,2) NOT NULL,
  "effectiveFrom" DATE NOT NULL,
  CONSTRAINT "EmployeeSalary_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EmployeeSalary_employeeId_key" UNIQUE ("employeeId")
);
CREATE TABLE "PayrollRun" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "status" "PayrollStatus" NOT NULL DEFAULT 'DRAFT',
  "processedById" TEXT,
  "processedAt" TIMESTAMP(3),
  "totalsJson" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PayrollRun_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Payslip" (
  "id" TEXT NOT NULL,
  "payrollRunId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "workedDays" DECIMAL(5,2) NOT NULL,
  "paidDays" DECIMAL(5,2) NOT NULL,
  "lopDays" DECIMAL(5,2) NOT NULL,
  "grossEarnings" DECIMAL(12,2) NOT NULL,
  "otPay" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "lateDeduction" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "totalDeductions" DECIMAL(12,2) NOT NULL,
  "netPay" DECIMAL(12,2) NOT NULL,
  "componentsJson" JSONB NOT NULL,
  CONSTRAINT "Payslip_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "JobOpening" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "departmentId" TEXT,
  "openings" INTEGER NOT NULL DEFAULT 1,
  "isOpen" BOOLEAN NOT NULL DEFAULT TRUE,
  "postedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobOpening_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "JobApplication" (
  "id" TEXT NOT NULL,
  "openingId" TEXT NOT NULL,
  "candidateName" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT,
  "resumeUrl" TEXT,
  "stage" TEXT NOT NULL DEFAULT 'APPLIED',
  "rating" INTEGER,
  "notes" TEXT,
  "appliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobApplication_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Goal" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "kra" TEXT,
  "weightage" INTEGER NOT NULL DEFAULT 20,
  "target" TEXT,
  "progress" INTEGER NOT NULL DEFAULT 0,
  "dueDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Goal_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Appraisal" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "cycleName" TEXT NOT NULL,
  "periodFrom" DATE NOT NULL,
  "periodTo" DATE NOT NULL,
  "selfRating" DECIMAL(4,2),
  "managerRating" DECIMAL(4,2),
  "finalRating" DECIMAL(4,2),
  "strengths" TEXT,
  "improvements" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Appraisal_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Skill" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "targetLevel" INTEGER NOT NULL DEFAULT 3,
  CONSTRAINT "Skill_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "EmployeeSkill" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "skillId" TEXT NOT NULL,
  "level" INTEGER NOT NULL DEFAULT 1,
  "certifiedAt" TIMESTAMP(3),
  "expiryAt" TIMESTAMP(3),
  CONSTRAINT "EmployeeSkill_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "TrainingProgram" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "description" TEXT,
  "durationHrs" INTEGER NOT NULL DEFAULT 1,
  "isMandatory" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TrainingProgram_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "TrainingAssignment" (
  "id" TEXT NOT NULL,
  "programId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "dueDate" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "score" DECIMAL(5,2),
  CONSTRAINT "TrainingAssignment_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ExpenseClaim" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'TRAVEL',
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "expenseDate" DATE NOT NULL,
  "receiptUrl" TEXT,
  "status" "RequestStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExpenseClaim_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Asset" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "serialNumber" TEXT,
  "purchaseDate" TIMESTAMP(3),
  "isAssigned" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Asset_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AssetAssignment" (
  "id" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "returnedAt" TIMESTAMP(3),
  "condition" TEXT,
  CONSTRAINT "AssetAssignment_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Contractor" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "licenseNo" TEXT,
  "contactPerson" TEXT,
  "phone" TEXT,
  "complianceJson" JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT "Contractor_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ContractorWorker" (
  "id" TEXT NOT NULL,
  "contractorId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "badgeNo" TEXT,
  "idProof" TEXT,
  "trade" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT "ContractorWorker_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SafetyIncident" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "locationId" TEXT,
  "employeeId" TEXT,
  "type" "IncidentType" NOT NULL,
  "severity" "IncidentSeverity" NOT NULL DEFAULT 'LOW',
  "description" TEXT NOT NULL,
  "correctiveAction" TEXT,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "closedAt" TIMESTAMP(3),
  CONSTRAINT "SafetyIncident_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PPEIssue" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "item" TEXT NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "returnDueAt" TIMESTAMP(3),
  "returnedAt" TIMESTAMP(3),
  "condition" TEXT,
  CONSTRAINT "PPEIssue_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Announcement" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "audience" "AnnouncementAudience" NOT NULL DEFAULT 'ALL',
  "departmentId" TEXT,
  "createdById" TEXT,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Announcement_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Notification" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT,
  "type" TEXT NOT NULL DEFAULT 'INFO',
  "link" TEXT,
  "isRead" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Document" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT,
  "name" TEXT NOT NULL,
  "type" "DocumentType" NOT NULL DEFAULT 'OTHER',
  "fileUrl" TEXT NOT NULL,
  "expiryDate" DATE,
  "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL,
  "companyId" TEXT,
  "userId" TEXT,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "metaJson" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Client" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" "ClientType" NOT NULL DEFAULT 'CUSTOMER',
  "gstin" TEXT,
  "pan" TEXT,
  "addressLine1" TEXT,
  "addressLine2" TEXT,
  "city" TEXT,
  "state" TEXT,
  "pincode" TEXT,
  "country" TEXT NOT NULL DEFAULT 'India',
  "contactPerson" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Client_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "number" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "dueDate" DATE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "cgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "sgst" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "igst" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "roundOff" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "total" DECIMAL(12,2) NOT NULL,
  "amountPaid" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "notes" TEXT,
  "termsText" TEXT,
  "createdById" TEXT,
  "tallySyncedAt" TIMESTAMP(3),
  "tallySyncVersion" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InvoiceLine" (
  "id" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "hsnCode" TEXT,
  "qty" DECIMAL(10,3) NOT NULL DEFAULT 1,
  "rate" DECIMAL(12,2) NOT NULL,
  "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 18,
  "amount" DECIMAL(12,2) NOT NULL,
  CONSTRAINT "InvoiceLine_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "TallySyncLog" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "version" TEXT NOT NULL DEFAULT 'prime2.1',
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "voucherCount" INTEGER NOT NULL DEFAULT 0,
  "message" TEXT,
  "initiatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TallySyncLog_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Department_companyId_code_key" ON "Department" ("companyId", "code");
CREATE UNIQUE INDEX "Designation_companyId_title_key" ON "Designation" ("companyId", "title");
CREATE UNIQUE INDEX "Location_companyId_name_key" ON "Location" ("companyId", "name");
CREATE UNIQUE INDEX "Employee_companyId_employeeCode_key" ON "Employee" ("companyId", "employeeCode");
CREATE INDEX "Employee_companyId_status_idx" ON "Employee" ("companyId", "status");
CREATE UNIQUE INDEX "ShiftType_companyId_code_key" ON "ShiftType" ("companyId", "code");
CREATE INDEX "ShiftAssignment_employeeId_startDate_idx" ON "ShiftAssignment" ("employeeId", "startDate");
CREATE UNIQUE INDEX "AttendanceRecord_employeeId_date_key" ON "AttendanceRecord" ("employeeId", "date");
CREATE INDEX "AttendanceRecord_companyId_date_idx" ON "AttendanceRecord" ("companyId", "date");
CREATE UNIQUE INDEX "RegularizationRequest_employeeId_date_key" ON "RegularizationRequest" ("employeeId", "date");
CREATE UNIQUE INDEX "Holiday_companyId_date_key" ON "Holiday" ("companyId", "date");
CREATE UNIQUE INDEX "OvertimeLog_employeeId_date_key" ON "OvertimeLog" ("employeeId", "date");
CREATE INDEX "OvertimeLog_companyId_status_idx" ON "OvertimeLog" ("companyId", "status");
CREATE UNIQUE INDEX "LeaveType_companyId_code_key" ON "LeaveType" ("companyId", "code");
CREATE UNIQUE INDEX "LeaveBalance_employeeId_leaveTypeId_year_key" ON "LeaveBalance" ("employeeId", "leaveTypeId", "year");
CREATE INDEX "LeaveRequest_employeeId_status_idx" ON "LeaveRequest" ("employeeId", "status");
CREATE UNIQUE INDEX "SalaryStructure_companyId_name_key" ON "SalaryStructure" ("companyId", "name");
CREATE UNIQUE INDEX "PayrollRun_companyId_month_key" ON "PayrollRun" ("companyId", "month");
CREATE UNIQUE INDEX "Payslip_payrollRunId_employeeId_key" ON "Payslip" ("payrollRunId", "employeeId");
CREATE UNIQUE INDEX "Skill_companyId_name_key" ON "Skill" ("companyId", "name");
CREATE UNIQUE INDEX "EmployeeSkill_employeeId_skillId_key" ON "EmployeeSkill" ("employeeId", "skillId");
CREATE UNIQUE INDEX "TrainingAssignment_programId_employeeId_key" ON "TrainingAssignment" ("programId", "employeeId");
CREATE UNIQUE INDEX "Client_companyId_code_key" ON "Client" ("companyId", "code");
CREATE INDEX "Client_companyId_type_idx" ON "Client" ("companyId", "type");
CREATE UNIQUE INDEX "Invoice_companyId_number_key" ON "Invoice" ("companyId", "number");
CREATE INDEX "Invoice_companyId_status_idx" ON "Invoice" ("companyId", "status");
CREATE INDEX "Invoice_companyId_date_idx" ON "Invoice" ("companyId", "date");
CREATE INDEX "InvoiceLine_invoiceId_idx" ON "InvoiceLine" ("invoiceId");
CREATE INDEX "TallySyncLog_companyId_createdAt_idx" ON "TallySyncLog" ("companyId", "createdAt");

ALTER TABLE "CompanySettings" ADD CONSTRAINT "CompanySettings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "User" ADD CONSTRAINT "User_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Department" ADD CONSTRAINT "Department_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Department" ADD CONSTRAINT "Department_parentDepartmentId_fkey" FOREIGN KEY ("parentDepartmentId") REFERENCES "Department" ("id") ON DELETE SET NULL;
ALTER TABLE "Designation" ADD CONSTRAINT "Designation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Location" ADD CONSTRAINT "Location_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "Designation" ("id") ON DELETE SET NULL;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location" ("id") ON DELETE SET NULL;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "Employee" ("id") ON DELETE SET NULL;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_defaultShiftId_fkey" FOREIGN KEY ("defaultShiftId") REFERENCES "ShiftType" ("id") ON DELETE SET NULL;
ALTER TABLE "ShiftType" ADD CONSTRAINT "ShiftType_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "ShiftAssignment" ADD CONSTRAINT "ShiftAssignment_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType" ("id") ON DELETE CASCADE;
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "ShiftAssignment" ("id") ON DELETE SET NULL;
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType" ("id") ON DELETE SET NULL;
ALTER TABLE "RegularizationRequest" ADD CONSTRAINT "RegularizationRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "Holiday" ADD CONSTRAINT "Holiday_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "ShiftType" ("id") ON DELETE SET NULL;
ALTER TABLE "OvertimeLog" ADD CONSTRAINT "OvertimeLog_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip" ("id") ON DELETE SET NULL;
ALTER TABLE "LeaveType" ADD CONSTRAINT "LeaveType_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "LeaveBalance" ADD CONSTRAINT "LeaveBalance_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType" ("id") ON DELETE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType" ("id") ON DELETE CASCADE;
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "Employee" ("id") ON DELETE SET NULL;
ALTER TABLE "SalaryStructure" ADD CONSTRAINT "SalaryStructure_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "EmployeeSalary" ADD CONSTRAINT "EmployeeSalary_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "EmployeeSalary" ADD CONSTRAINT "EmployeeSalary_structureId_fkey" FOREIGN KEY ("structureId") REFERENCES "SalaryStructure" ("id") ON DELETE CASCADE;
ALTER TABLE "PayrollRun" ADD CONSTRAINT "PayrollRun_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_payrollRunId_fkey" FOREIGN KEY ("payrollRunId") REFERENCES "PayrollRun" ("id") ON DELETE CASCADE;
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "JobOpening" ADD CONSTRAINT "JobOpening_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "JobApplication" ADD CONSTRAINT "JobApplication_openingId_fkey" FOREIGN KEY ("openingId") REFERENCES "JobOpening" ("id") ON DELETE CASCADE;
ALTER TABLE "Skill" ADD CONSTRAINT "Skill_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "EmployeeSkill" ADD CONSTRAINT "EmployeeSkill_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "EmployeeSkill" ADD CONSTRAINT "EmployeeSkill_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "Skill" ("id") ON DELETE CASCADE;
ALTER TABLE "TrainingProgram" ADD CONSTRAINT "TrainingProgram_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "TrainingAssignment" ADD CONSTRAINT "TrainingAssignment_programId_fkey" FOREIGN KEY ("programId") REFERENCES "TrainingProgram" ("id") ON DELETE CASCADE;
ALTER TABLE "TrainingAssignment" ADD CONSTRAINT "TrainingAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "ExpenseClaim" ADD CONSTRAINT "ExpenseClaim_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset" ("id") ON DELETE CASCADE;
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "Contractor" ADD CONSTRAINT "Contractor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location" ("id") ON DELETE SET NULL;
ALTER TABLE "SafetyIncident" ADD CONSTRAINT "SafetyIncident_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE SET NULL;
ALTER TABLE "PPEIssue" ADD CONSTRAINT "PPEIssue_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "Announcement" ADD CONSTRAINT "Announcement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Announcement" ADD CONSTRAINT "Announcement_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department" ("id") ON DELETE SET NULL;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE;
ALTER TABLE "Document" ADD CONSTRAINT "Document_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE;
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE SET NULL;
ALTER TABLE "Client" ADD CONSTRAINT "Client_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client" ("id") ON DELETE RESTRICT;
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice" ("id") ON DELETE CASCADE;
ALTER TABLE "TallySyncLog" ADD CONSTRAINT "TallySyncLog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company" ("id") ON DELETE CASCADE;
