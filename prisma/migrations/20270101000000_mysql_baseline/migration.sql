-- Nypun HRMS: MySQL baseline (MySQL 8.0.16+ / Percona 8.4).
-- Generated with `prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script`,
-- then post-processed: case-sensitive base64url/key columns get COLLATE utf8mb4_bin
-- (PushSubscription.endpoint, WebAuthnCredential.credentialId,
-- WebAuthnChallenge.challenge, IdempotencyKey.key).
-- Every table is created with DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, so local
-- MySQL 8.0 and the server behave the same whatever their server default collation is.
-- Plain DDL only (no compound statements): safe to run statement by statement or as one script.
-- The PostgreSQL history lives in prisma/migrations-postgres-archive/ (not applied).

-- CreateTable
CREATE TABLE `Company` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `legalName` TEXT NULL,
    `country` VARCHAR(191) NOT NULL DEFAULT 'IN',
    `currency` VARCHAR(191) NOT NULL DEFAULT 'INR',
    `timezone` VARCHAR(191) NOT NULL DEFAULT 'Asia/Kolkata',
    `logoUrl` TEXT NULL,
    `isSuspended` BOOLEAN NOT NULL DEFAULT false,
    `createdByPlatformAdminId` VARCHAR(191) NULL,
    `platformPlanId` VARCHAR(191) NULL,
    `trialEndsAt` DATE NULL,
    `paidUntil` DATE NULL,
    `billingCycle` VARCHAR(191) NOT NULL DEFAULT 'MONTHLY',
    `modulesJson` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Company_code_key`(`code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PlatformAdmin` (
    `id` VARCHAR(191) NOT NULL,
    `slot` INTEGER NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `passwordHash` VARCHAR(191) NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `tokenVersion` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PlatformAdmin_slot_key`(`slot`),
    UNIQUE INDEX `PlatformAdmin_email_key`(`email`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PlatformPlan` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `monthlyPrice` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `annualPrice` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `description` TEXT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `PlatformPlan_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PlatformAuditLog` (
    `id` VARCHAR(191) NOT NULL,
    `adminId` VARCHAR(191) NOT NULL,
    `action` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NULL,
    `details` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `PlatformAuditLog_companyId_createdAt_idx`(`companyId`, `createdAt`),
    INDEX `PlatformAuditLog_adminId_createdAt_idx`(`adminId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CompanySettings` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `otRuleJson` JSON NOT NULL,
    `lateRuleJson` JSON NOT NULL,
    `payrollJson` JSON NOT NULL,
    `weekOffDays` INTEGER NOT NULL DEFAULT 0,
    `enforceGeoFence` BOOLEAN NOT NULL DEFAULT false,
    `attendanceLockRequired` BOOLEAN NOT NULL DEFAULT false,
    `duplicatePunchMinutes` INTEGER NOT NULL DEFAULT 2,
    `billingJson` JSON NULL,
    `biometricJson` JSON NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    `assetPolicyJson` JSON NULL,
    `alertPolicyJson` JSON NULL,
    `disciplinePolicyJson` JSON NULL,

    UNIQUE INDEX `CompanySettings_companyId_key`(`companyId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `User` (
    `id` VARCHAR(191) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `passwordHash` VARCHAR(191) NOT NULL,
    `role` ENUM('ADMIN', 'HR', 'MANAGER', 'EMPLOYEE', 'CONTRACTOR') NOT NULL DEFAULT 'EMPLOYEE',
    `companyId` VARCHAR(191) NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `mustChangePassword` BOOLEAN NOT NULL DEFAULT true,
    `tokenVersion` INTEGER NOT NULL DEFAULT 0,
    `pinHash` VARCHAR(191) NULL,
    `pinSetAt` DATETIME(3) NULL,
    `lastLoginAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `User_email_key`(`email`),
    INDEX `User_companyId_pinHash_idx`(`companyId`, `pinHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Department` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `headEmployeeId` VARCHAR(191) NULL,
    `parentDepartmentId` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,

    UNIQUE INDEX `Department_companyId_code_key`(`companyId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Designation` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `level` INTEGER NOT NULL DEFAULT 1,

    UNIQUE INDEX `Designation_companyId_title_key`(`companyId`, `title`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Location` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `address` TEXT NULL,
    `geoLat` DOUBLE NULL,
    `geoLng` DOUBLE NULL,
    `geoFenceRadiusM` INTEGER NOT NULL DEFAULT 200,
    `code` VARCHAR(191) NULL,
    `kind` ENUM('PLANT', 'OFFICE', 'WAREHOUSE', 'SITE') NOT NULL DEFAULT 'PLANT',
    `state` VARCHAR(191) NULL,
    `headEmployeeId` VARCHAR(191) NULL,
    `pfEstablishmentCode` VARCHAR(191) NULL,
    `esiEmployerCode` VARCHAR(191) NULL,
    `factoryLicenceNo` VARCHAR(191) NULL,
    `factoryLicenceValidTo` DATE NULL,
    `ptRegistrationNo` VARCHAR(191) NULL,
    `lwfRegistrationNo` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `minWageIndustry` VARCHAR(255) NULL,
    `minWageZone` VARCHAR(191) NULL,

    UNIQUE INDEX `Location_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Employee` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeCode` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NULL,
    `firstName` VARCHAR(191) NOT NULL,
    `lastName` VARCHAR(191) NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `gender` ENUM('MALE', 'FEMALE', 'OTHER') NULL,
    `dateOfBirth` DATE NULL,
    `dateOfJoining` DATE NOT NULL,
    `dateOfLeaving` DATE NULL,
    `photoUrl` TEXT NULL,
    `address` TEXT NULL,
    `departmentId` VARCHAR(191) NULL,
    `designationId` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `managerId` VARCHAR(191) NULL,
    `employmentType` ENUM('PERMANENT', 'CONTRACT', 'INTERN', 'TRAINEE') NOT NULL DEFAULT 'PERMANENT',
    `status` ENUM('ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED') NOT NULL DEFAULT 'ACTIVE',
    `noticePeriodDays` INTEGER NULL,
    `probationEndsOn` DATE NULL,
    `confirmedOn` DATE NULL,
    `defaultShiftId` VARCHAR(191) NULL,
    `baseSalary` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `bankName` VARCHAR(191) NULL,
    `bankAccount` VARCHAR(191) NULL,
    `bankIfsc` VARCHAR(191) NULL,
    `panNumber` VARCHAR(191) NULL,
    `uanNumber` VARCHAR(191) NULL,
    `pfNumber` VARCHAR(191) NULL,
    `esiNumber` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `skillCategory` VARCHAR(191) NULL,
    `pfApplicable` BOOLEAN NOT NULL DEFAULT true,
    `epsEligible` BOOLEAN NOT NULL DEFAULT true,
    `higherPensionOpted` BOOLEAN NOT NULL DEFAULT false,
    `ptExempt` BOOLEAN NOT NULL DEFAULT false,

    UNIQUE INDEX `Employee_userId_key`(`userId`),
    INDEX `Employee_companyId_status_idx`(`companyId`, `status`),
    UNIQUE INDEX `Employee_companyId_employeeCode_key`(`companyId`, `employeeCode`),
    UNIQUE INDEX `Employee_companyId_email_key`(`companyId`, `email`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ShiftType` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `startTime` VARCHAR(191) NOT NULL,
    `endTime` VARCHAR(191) NOT NULL,
    `graceMinutes` INTEGER NOT NULL DEFAULT 10,
    `breakMinutes` INTEGER NOT NULL DEFAULT 60,
    `isNightShift` BOOLEAN NOT NULL DEFAULT false,
    `workingDays` INTEGER NOT NULL DEFAULT 6,
    `color` VARCHAR(191) NOT NULL DEFAULT '#4F46E5',
    `locationId` VARCHAR(191) NULL,

    UNIQUE INDEX `ShiftType_companyId_code_key`(`companyId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ShiftAssignment` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `shiftTypeId` VARCHAR(191) NOT NULL,
    `startDate` DATE NOT NULL,
    `endDate` DATE NULL,
    `isRecurring` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ShiftAssignment_employeeId_startDate_idx`(`employeeId`, `startDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ShiftSwapRequest` (
    `id` VARCHAR(191) NOT NULL,
    `requesterId` VARCHAR(191) NOT NULL,
    `targetId` VARCHAR(191) NOT NULL,
    `assignmentId` VARCHAR(191) NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `companyId` VARCHAR(191) NULL,
    `date` DATE NULL,
    `fromShiftTypeId` VARCHAR(191) NULL,
    `toShiftTypeId` VARCHAR(191) NULL,
    `reason` TEXT NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AttendanceRecord` (
    `siteAssignmentId` VARCHAR(191) NULL,
    `inDistance` INTEGER NULL,
    `outDistance` INTEGER NULL,
    `inAccuracy` DOUBLE NULL,
    `outAccuracy` DOUBLE NULL,
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `shiftTypeId` VARCHAR(191) NULL,
    `checkInAt` DATETIME(3) NULL,
    `checkOutAt` DATETIME(3) NULL,
    `checkInGeoLat` DOUBLE NULL,
    `checkInGeoLng` DOUBLE NULL,
    `checkOutGeoLat` DOUBLE NULL,
    `checkOutGeoLng` DOUBLE NULL,
    `source` ENUM('PWA', 'WEB', 'MOBILE_APP', 'BIOMETRIC', 'MANUAL', 'FACE_KIOSK') NOT NULL DEFAULT 'PWA',
    `status` ENUM('PRESENT', 'LATE', 'HALF_DAY', 'ABSENT', 'ON_LEAVE', 'WEEK_OFF', 'HOLIDAY') NOT NULL DEFAULT 'ABSENT',
    `appliedGraceMinutes` INTEGER NULL,
    `adjustedMinutes` INTEGER NOT NULL DEFAULT 0,
    `lateMinutes` INTEGER NOT NULL DEFAULT 0,
    `earlyLeaveMinutes` INTEGER NOT NULL DEFAULT 0,
    `workedMinutes` INTEGER NOT NULL DEFAULT 0,
    `otMinutes` INTEGER NOT NULL DEFAULT 0,
    `isRegularized` BOOLEAN NOT NULL DEFAULT false,
    `notes` TEXT NULL,
    `biometricJson` JSON NULL,
    `webauthnJson` JSON NULL,
    `presenceMethod` VARCHAR(191) NULL,
    `punchInSlipId` VARCHAR(191) NULL,
    `punchOutSlipId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AttendanceRecord_siteAssignmentId_key`(`siteAssignmentId`),
    UNIQUE INDEX `AttendanceRecord_punchInSlipId_key`(`punchInSlipId`),
    UNIQUE INDEX `AttendanceRecord_punchOutSlipId_key`(`punchOutSlipId`),
    INDEX `AttendanceRecord_companyId_date_idx`(`companyId`, `date`),
    UNIQUE INDEX `AttendanceRecord_employeeId_date_key`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PunchVerification` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(191) NOT NULL,
    `purpose` TEXT NOT NULL,
    `moment` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `consumedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `PunchVerification_tokenHash_key`(`tokenHash`),
    INDEX `PunchVerification_company_employee_expires_idx`(`companyId`, `employeeId`, `expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FaceTemplate` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `vector` JSON NOT NULL,
    `samples` INTEGER NOT NULL DEFAULT 0,
    `quality` DOUBLE NULL,
    `engine` VARCHAR(191) NOT NULL DEFAULT 'face-api',
    `status` VARCHAR(191) NOT NULL DEFAULT 'ACTIVE',
    `consentJson` JSON NULL,
    `enrolledBy` VARCHAR(191) NOT NULL,
    `enrolledAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `revokedAt` DATETIME(3) NULL,
    `revokedBy` VARCHAR(191) NULL,

    UNIQUE INDEX `FaceTemplate_templateId_key`(`templateId`),
    INDEX `FaceTemplate_company_employee_status_idx`(`companyId`, `employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FaceAttempt` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `templateId` VARCHAR(191) NULL,
    `similarity` DOUBLE NOT NULL,
    `distance` DOUBLE NOT NULL,
    `quality` DOUBLE NOT NULL,
    `outcome` VARCHAR(191) NOT NULL,
    `stationId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `FaceAttempt_company_employee_created_idx`(`companyId`, `employeeId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebAuthnCredential` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `credentialId` VARCHAR(768) COLLATE utf8mb4_bin NOT NULL,
    `publicKey` LONGBLOB NOT NULL,
    `counter` INTEGER NOT NULL DEFAULT 0,
    `transports` JSON NULL,
    `deviceType` VARCHAR(191) NULL,
    `backedUp` BOOLEAN NOT NULL DEFAULT false,
    `label` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NULL,

    UNIQUE INDEX `WebAuthnCredential_credentialId_key`(`credentialId`),
    INDEX `WebAuthnCredential_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebAuthnChallenge` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `challenge` VARCHAR(255) COLLATE utf8mb4_bin NOT NULL,
    `purpose` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `WebAuthnChallenge_challenge_key`(`challenge`),
    INDEX `WebAuthnChallenge_user_purpose_expires_idx`(`userId`, `purpose`, `expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PunchDevice` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `keyHash` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `latitude` DOUBLE NULL,
    `longitude` DOUBLE NULL,
    `radius` INTEGER NOT NULL DEFAULT 200,
    `requireFace` BOOLEAN NOT NULL DEFAULT true,
    `allowBuddy` BOOLEAN NOT NULL DEFAULT false,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `lastSeenAt` DATETIME(3) NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `direction` ENUM('IN', 'OUT', 'BOTH') NOT NULL DEFAULT 'BOTH',
    `deviceType` ENUM('FACE_KIOSK', 'BIOMETRIC_MACHINE', 'RFID_READER', 'PIN_TERMINAL') NOT NULL DEFAULT 'FACE_KIOSK',
    `vendor` VARCHAR(191) NULL,
    `model` VARCHAR(191) NULL,
    `serialNo` VARCHAR(191) NULL,
    `ipAddress` VARCHAR(191) NULL,
    `heartbeatIntervalMin` INTEGER NOT NULL DEFAULT 15,
    `lastHeartbeatAt` DATETIME(3) NULL,
    `offlineAlertedAt` DATETIME(3) NULL,

    UNIQUE INDEX `PunchDevice_companyId_code_key`(`companyId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RegularizationRequest` (
    `revision` INTEGER NOT NULL DEFAULT 1,
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `checkInAt` DATETIME(3) NOT NULL,
    `checkOutAt` DATETIME(3) NOT NULL,
    `reason` TEXT NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewerId` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `reviewNote` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `RegularizationRequest_employeeId_createdAt_idx`(`employeeId`, `createdAt`),
    UNIQUE INDEX `RegularizationRequest_employeeId_date_key`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Holiday` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `region` VARCHAR(191) NULL,
    `isPaid` BOOLEAN NOT NULL DEFAULT true,

    UNIQUE INDEX `Holiday_companyId_date_key`(`companyId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OvertimeLog` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `shiftTypeId` VARCHAR(191) NULL,
    `otType` ENUM('WEEKDAY', 'WEEK_OFF', 'HOLIDAY', 'NIGHT') NOT NULL DEFAULT 'WEEKDAY',
    `plannedMinutes` INTEGER NULL,
    `payableMinutes` INTEGER NULL,
    `actualMinutes` INTEGER NOT NULL DEFAULT 0,
    `multiplier` DECIMAL(4, 2) NOT NULL DEFAULT 1.5,
    `status` ENUM('AUTO_DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAID') NOT NULL DEFAULT 'AUTO_DRAFT',
    `approvedById` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `reason` TEXT NULL,
    `payslipId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `OvertimeLog_companyId_status_idx`(`companyId`, `status`),
    UNIQUE INDEX `OvertimeLog_employeeId_date_key`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LeaveType` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `annualQuota` DECIMAL(6, 2) NOT NULL DEFAULT 12,
    `accrualPerMonth` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `isCarryForward` BOOLEAN NOT NULL DEFAULT false,
    `maxCarryForward` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `isEncashable` BOOLEAN NOT NULL DEFAULT false,
    `requiresDocument` BOOLEAN NOT NULL DEFAULT false,
    `isPaid` BOOLEAN NOT NULL DEFAULT true,
    `sandwichRule` BOOLEAN NOT NULL DEFAULT false,
    `accrualMode` VARCHAR(191) NOT NULL DEFAULT 'ANNUAL',

    UNIQUE INDEX `LeaveType_companyId_code_key`(`companyId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LeaveBalance` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `leaveTypeId` VARCHAR(191) NOT NULL,
    `year` INTEGER NOT NULL,
    `entitled` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `used` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `pending` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `carriedForward` DECIMAL(6, 2) NOT NULL DEFAULT 0,

    UNIQUE INDEX `LeaveBalance_employeeId_leaveTypeId_year_key`(`employeeId`, `leaveTypeId`, `year`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LeaveRequest` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `leaveTypeId` VARCHAR(191) NOT NULL,
    `startDate` DATE NOT NULL,
    `endDate` DATE NOT NULL,
    `days` DECIMAL(6, 2) NOT NULL,
    `isHalfDay` BOOLEAN NOT NULL DEFAULT false,
    `reason` TEXT NOT NULL,
    `attachmentUrl` TEXT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewerId` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `reviewNote` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `LeaveRequest_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SalaryStructure` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `currency` VARCHAR(191) NOT NULL DEFAULT 'INR',
    `componentsJson` JSON NOT NULL,
    `isDefault` BOOLEAN NOT NULL DEFAULT false,
    `description` TEXT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `SalaryStructure_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `EmployeeSalary` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `structureId` VARCHAR(191) NOT NULL,
    `basicAmount` DECIMAL(12, 2) NOT NULL,
    `effectiveFrom` DATE NOT NULL,

    UNIQUE INDEX `EmployeeSalary_employeeId_key`(`employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `HrmsLock` (
    `lockKey` VARCHAR(255) NOT NULL,

    PRIMARY KEY (`lockKey`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `HrmsLockIntent` (
    `lockKey` VARCHAR(255) NOT NULL,
    `connId` BIGINT NOT NULL,

    PRIMARY KEY (`lockKey`, `connId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `HrmsTxFlag` (
    `connId` BIGINT NOT NULL,
    `flag` VARCHAR(32) NOT NULL,

    PRIMARY KEY (`connId`, `flag`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PayrollRun` (
    `approvedById` VARCHAR(191) NULL,
    `approvedAt` DATETIME(3) NULL,
    `paidAt` DATETIME(3) NULL,
    `paymentReference` VARCHAR(191) NULL,
    `bankLedger` VARCHAR(191) NULL,
    `paymentDate` DATE NULL,
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `month` VARCHAR(191) NOT NULL,
    `status` ENUM('DRAFT', 'PROCESSING', 'COMPLETED', 'LOCKED', 'FAILED') NOT NULL DEFAULT 'DRAFT',
    `processedById` VARCHAR(191) NULL,
    `processedAt` DATETIME(3) NULL,
    `totalsJson` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `PayrollRun_companyId_paymentReference_key`(`companyId`, `paymentReference`),
    UNIQUE INDEX `PayrollRun_companyId_month_key`(`companyId`, `month`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Payslip` (
    `id` VARCHAR(191) NOT NULL,
    `payrollRunId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `workedDays` DECIMAL(5, 2) NOT NULL,
    `paidDays` DECIMAL(5, 2) NOT NULL,
    `lopDays` DECIMAL(5, 2) NOT NULL,
    `grossEarnings` DECIMAL(12, 2) NOT NULL,
    `otPay` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `lateDeduction` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `totalDeductions` DECIMAL(12, 2) NOT NULL,
    `netPay` DECIMAL(12, 2) NOT NULL,
    `componentsJson` JSON NOT NULL,
    `locationId` VARCHAR(191) NULL,

    INDEX `Payslip_locationId_idx`(`locationId`),
    UNIQUE INDEX `Payslip_payrollRunId_employeeId_key`(`payrollRunId`, `employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `JobOpening` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `description` TEXT NULL,
    `departmentId` VARCHAR(191) NULL,
    `openings` INTEGER NOT NULL DEFAULT 1,
    `isOpen` BOOLEAN NOT NULL DEFAULT true,
    `postedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `requisitionId` VARCHAR(191) NULL,
    `designationId` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `closesOn` DATE NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `JobApplication` (
    `id` VARCHAR(191) NOT NULL,
    `openingId` VARCHAR(191) NOT NULL,
    `candidateName` TEXT NOT NULL,
    `email` VARCHAR(254) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `resumeUrl` TEXT NULL,
    `stage` VARCHAR(191) NOT NULL DEFAULT 'APPLIED',
    `rating` INTEGER NULL,
    `notes` TEXT NULL,
    `appliedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `companyId` VARCHAR(191) NULL,
    `source` VARCHAR(191) NULL,
    `currentCtc` DECIMAL(14, 2) NULL,
    `expectedCtc` DECIMAL(14, 2) NULL,
    `noticeDays` INTEGER NULL,
    `resumeDocumentId` VARCHAR(191) NULL,
    `rejectReason` TEXT NULL,
    `employeeId` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Goal` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `kra` TEXT NULL,
    `weightage` INTEGER NOT NULL DEFAULT 20,
    `target` TEXT NULL,
    `progress` INTEGER NOT NULL DEFAULT 0,
    `dueDate` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `companyId` VARCHAR(191) NULL,
    `cycleId` VARCHAR(191) NULL,
    `appraisalId` VARCHAR(191) NULL,
    `selfScore` DECIMAL(5, 2) NULL,
    `managerScore` DECIMAL(5, 2) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'ACTIVE',
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Appraisal` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `cycleName` VARCHAR(191) NOT NULL,
    `periodFrom` DATE NOT NULL,
    `periodTo` DATE NOT NULL,
    `selfRating` DECIMAL(4, 2) NULL,
    `managerRating` DECIMAL(4, 2) NULL,
    `finalRating` DECIMAL(4, 2) NULL,
    `strengths` TEXT NULL,
    `improvements` TEXT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'DRAFT',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `companyId` VARCHAR(191) NULL,
    `cycleId` VARCHAR(191) NULL,
    `managerUserId` VARCHAR(191) NULL,
    `goalScore` DECIMAL(5, 2) NULL,
    `competencyScore` DECIMAL(5, 2) NULL,
    `scoreJson` JSON NULL,
    `recommendedIncrementPct` DECIMAL(6, 2) NULL,
    `incrementId` VARCHAR(191) NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `submittedAt` DATETIME(3) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Skill` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `category` VARCHAR(191) NOT NULL DEFAULT 'GENERAL',
    `targetLevel` INTEGER NOT NULL DEFAULT 3,

    UNIQUE INDEX `Skill_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `EmployeeSkill` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `skillId` VARCHAR(191) NOT NULL,
    `level` INTEGER NOT NULL DEFAULT 1,
    `certifiedAt` DATETIME(3) NULL,
    `expiryAt` DATETIME(3) NULL,

    UNIQUE INDEX `EmployeeSkill_employeeId_skillId_key`(`employeeId`, `skillId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TrainingProgram` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `category` VARCHAR(191) NOT NULL DEFAULT 'GENERAL',
    `description` TEXT NULL,
    `durationHrs` INTEGER NOT NULL DEFAULT 1,
    `isMandatory` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `validityMonths` INTEGER NULL,
    `skillId` VARCHAR(191) NULL,
    `provider` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TrainingAssignment` (
    `id` VARCHAR(191) NOT NULL,
    `programId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `dueDate` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `score` DECIMAL(5, 2) NULL,
    `sessionId` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'ASSIGNED',
    `nominatedById` VARCHAR(191) NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `attended` BOOLEAN NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `TrainingAssignment_programId_employeeId_key`(`programId`, `employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ExpenseClaim` (
    `reviewNote` TEXT NULL,
    `paidAt` DATETIME(3) NULL,
    `paymentRef` VARCHAR(191) NULL,
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `category` VARCHAR(191) NOT NULL DEFAULT 'TRAVEL',
    `amount` DECIMAL(12, 2) NOT NULL,
    `currency` VARCHAR(191) NOT NULL DEFAULT 'INR',
    `expenseDate` DATE NOT NULL,
    `receiptUrl` TEXT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewedById` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Asset` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `category` VARCHAR(191) NOT NULL,
    `serialNumber` VARCHAR(191) NULL,
    `purchaseDate` DATETIME(3) NULL,
    `isAssigned` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `locationId` VARCHAR(191) NULL,
    `assetTag` VARCHAR(191) NULL,
    `purchaseCost` DECIMAL(12, 2) NULL,
    `depreciationMethod` VARCHAR(191) NOT NULL DEFAULT 'NONE',
    `usefulLifeMonths` INTEGER NULL,
    `salvageValue` DECIMAL(12, 2) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'IN_STOCK',
    `condition` TEXT NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AssetAssignment` (
    `id` VARCHAR(191) NOT NULL,
    `assetId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `assignedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `returnedAt` DATETIME(3) NULL,
    `condition` TEXT NULL,
    `issuedById` VARCHAR(191) NULL,
    `conditionAtIssue` TEXT NULL,
    `conditionAtReturn` TEXT NULL,
    `returnAcceptedById` VARCHAR(191) NULL,
    `acknowledgedAt` DATETIME(3) NULL,
    `dueBackOn` DATE NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Contractor` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `licenseNo` VARCHAR(191) NULL,
    `contactPerson` VARCHAR(191) NULL,
    `phone` VARCHAR(191) NULL,
    `complianceJson` JSON NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `userId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `Contractor_userId_key`(`userId`),
    INDEX `Contractor_companyId_isActive_idx`(`companyId`, `isActive`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ContractorWorker` (
    `employeeId` VARCHAR(191) NULL,
    `date` DATE NULL,
    `id` VARCHAR(191) NOT NULL,
    `contractorId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `badgeNo` VARCHAR(191) NULL,
    `idProof` TEXT NULL,
    `trade` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,

    INDEX `ContractorWorker_contractorId_date_idx`(`contractorId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SafetyIncident` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `employeeId` VARCHAR(191) NULL,
    `type` ENUM('NEAR_MISS', 'INJURY', 'PROPERTY_DAMAGE', 'HAZARD') NOT NULL,
    `severity` ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'LOW',
    `description` TEXT NOT NULL,
    `correctiveAction` TEXT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'OPEN',
    `reportedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `closedAt` DATETIME(3) NULL,
    `incidentNo` VARCHAR(191) NULL,
    `occurredAt` DATETIME(3) NULL,
    `area` TEXT NULL,
    `injuredEmployeeId` VARCHAR(191) NULL,
    `injuryNature` TEXT NULL,
    `bodyPart` TEXT NULL,
    `lostDays` INTEGER NULL,
    `rootCause` TEXT NULL,
    `actionOwnerId` VARCHAR(191) NULL,
    `actionDueOn` DATE NULL,
    `reportable` BOOLEAN NOT NULL DEFAULT false,
    `authorityReportedOn` DATE NULL,
    `authorityRef` TEXT NULL,
    `createdById` VARCHAR(191) NULL,
    `closedById` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SafetyIncident_companyId_status_reportedAt_idx`(`companyId`, `status`, `reportedAt`),
    UNIQUE INDEX `SafetyIncident_companyId_incidentNo_key`(`companyId`, `incidentNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PPEIssue` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `item` TEXT NOT NULL,
    `issuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `returnDueAt` DATETIME(3) NULL,
    `returnedAt` DATETIME(3) NULL,
    `condition` TEXT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Announcement` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `body` TEXT NOT NULL,
    `audience` ENUM('ALL', 'DEPARTMENT', 'LOCATION') NOT NULL DEFAULT 'ALL',
    `departmentId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NULL,
    `publishedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Notification` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `body` TEXT NULL,
    `type` VARCHAR(191) NOT NULL DEFAULT 'INFO',
    `link` TEXT NULL,
    `isRead` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `pushedAt` DATETIME(3) NULL,

    INDEX `Notification_userId_isRead_createdAt_idx`(`userId`, `isRead`, `createdAt`),
    INDEX `Notification_pushedAt_createdAt_idx`(`pushedAt`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PushSubscription` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `endpoint` VARCHAR(1000) COLLATE utf8mb4_bin NOT NULL,
    `p256dh` VARCHAR(255) NOT NULL,
    `auth` VARCHAR(191) NOT NULL,
    `userAgent` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NULL,

    UNIQUE INDEX `PushSubscription_endpoint_key`(`endpoint`(768)),
    INDEX `PushSubscription_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `IdempotencyKey` (
    `id` VARCHAR(191) NOT NULL,
    `key` VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    `userId` VARCHAR(191) NULL,
    `path` TEXT NOT NULL,
    `status` INTEGER NULL,
    `body` LONGTEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `IdempotencyKey_key_key`(`key`),
    INDEX `IdempotencyKey_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Document` (
    `category` VARCHAR(191) NULL,
    `encrypted` LONGBLOB NULL,
    `mime` VARCHAR(191) NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `verifiedBy` VARCHAR(191) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `remarks` TEXT NULL,
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NULL,
    `name` VARCHAR(191) NOT NULL,
    `type` ENUM('OFFER_LETTER', 'APPOINTMENT_LETTER', 'ID_PROOF', 'CERTIFICATE', 'CONTRACT', 'OTHER') NOT NULL DEFAULT 'OTHER',
    `fileUrl` TEXT NOT NULL,
    `expiryDate` DATE NULL,
    `uploadedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `companyId` VARCHAR(191) NULL,
    `ownerKind` VARCHAR(191) NOT NULL DEFAULT 'EMPLOYEE',

    INDEX `Document_companyId_ownerKind_idx`(`companyId`, `ownerKind`),
    INDEX `Document_employeeId_idx`(`employeeId`),
    INDEX `Document_expiryDate_idx`(`expiryDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditLog` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NULL,
    `userId` VARCHAR(191) NULL,
    `action` VARCHAR(191) NOT NULL,
    `entity` VARCHAR(191) NOT NULL,
    `entityId` VARCHAR(191) NULL,
    `metaJson` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AuditLog_companyId_createdAt_idx`(`companyId`, `createdAt`),
    INDEX `AuditLog_companyId_entity_entityId_idx`(`companyId`, `entity`, `entityId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RateLimitBucket` (
    `key` VARCHAR(191) NOT NULL,
    `windowStart` DATETIME(3) NOT NULL,
    `count` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `RateLimitBucket_updatedAt_idx`(`updatedAt`),
    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Client` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `type` ENUM('CUSTOMER', 'VENDOR') NOT NULL DEFAULT 'CUSTOMER',
    `gstin` VARCHAR(191) NULL,
    `pan` VARCHAR(191) NULL,
    `addressLine1` TEXT NULL,
    `addressLine2` TEXT NULL,
    `city` VARCHAR(191) NULL,
    `state` VARCHAR(191) NULL,
    `pincode` VARCHAR(191) NULL,
    `country` VARCHAR(191) NOT NULL DEFAULT 'India',
    `contactPerson` VARCHAR(191) NULL,
    `phone` VARCHAR(191) NULL,
    `email` VARCHAR(254) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Client_companyId_type_idx`(`companyId`, `type`),
    UNIQUE INDEX `Client_companyId_code_key`(`companyId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Invoice` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `number` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `dueDate` DATE NULL,
    `status` ENUM('DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED') NOT NULL DEFAULT 'DRAFT',
    `subtotal` DECIMAL(12, 2) NOT NULL,
    `discount` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `cgst` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `sgst` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `igst` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `roundOff` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `total` DECIMAL(12, 2) NOT NULL,
    `amountPaid` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `notes` TEXT NULL,
    `termsText` TEXT NULL,
    `createdById` VARCHAR(191) NULL,
    `tallySyncedAt` DATETIME(3) NULL,
    `tallySyncVersion` VARCHAR(191) NULL,
    `tallySyncClaimId` VARCHAR(191) NULL,
    `tallySyncClaimedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Invoice_companyId_status_idx`(`companyId`, `status`),
    INDEX `Invoice_companyId_date_idx`(`companyId`, `date`),
    INDEX `Invoice_companyId_tallySyncClaimId_idx`(`companyId`, `tallySyncClaimId`),
    UNIQUE INDEX `Invoice_companyId_number_key`(`companyId`, `number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `InvoiceLine` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `description` TEXT NOT NULL,
    `hsnCode` VARCHAR(191) NULL,
    `qty` DECIMAL(10, 3) NOT NULL DEFAULT 1,
    `rate` DECIMAL(12, 2) NOT NULL,
    `gstRate` DECIMAL(5, 2) NOT NULL DEFAULT 18,
    `amount` DECIMAL(12, 2) NOT NULL,

    INDEX `InvoiceLine_invoiceId_idx`(`invoiceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TallySyncLog` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `endpoint` TEXT NOT NULL,
    `version` VARCHAR(191) NOT NULL DEFAULT 'prime2.1',
    `kind` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL,
    `voucherCount` INTEGER NOT NULL DEFAULT 0,
    `message` TEXT NULL,
    `initiatedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TallySyncLog_companyId_createdAt_idx`(`companyId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LateAdjustment` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `requestedMinutes` INTEGER NOT NULL,
    `approvedMinutes` INTEGER NOT NULL DEFAULT 0,
    `requestedSeconds` INTEGER NULL,
    `approvedSeconds` INTEGER NULL,
    `reason` TEXT NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewerId` VARCHAR(191) NULL,
    `reviewNote` TEXT NULL,
    `reviewedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `LateAdjustment_employeeId_date_idx`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SalaryRevision` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `effectiveFrom` DATE NOT NULL,
    `basicAmount` DECIMAL(12, 2) NOT NULL,
    `changedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `SalaryRevision_employeeId_effectiveFrom_key`(`employeeId`, `effectiveFrom`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WorkSite` (
    `id` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `address` TEXT NOT NULL,
    `lat` DOUBLE NOT NULL,
    `lng` DOUBLE NOT NULL,
    `radius` INTEGER NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,

    UNIQUE INDEX `WorkSite_clientId_name_key`(`clientId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SiteAssignment` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `siteId` VARCHAR(191) NOT NULL,
    `shiftId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `purpose` TEXT NOT NULL,
    `supervisor` TEXT NOT NULL,
    `assignedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SiteAssignment_siteId_date_idx`(`siteId`, `date`),
    UNIQUE INDEX `SiteAssignment_employeeId_date_key`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `GatePass` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `destination` TEXT NOT NULL,
    `reason` TEXT NOT NULL,
    `expectedAt` DATETIME(3) NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `paid` BOOLEAN NOT NULL DEFAULT true,
    `reviewer` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `exitAt` DATETIME(3) NULL,
    `returnAt` DATETIME(3) NULL,
    `exitPoint` JSON NULL,
    `returnPoint` JSON NULL,
    `minutes` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `GatePass_employeeId_date_idx`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SalaryAdvance` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `reason` TEXT NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewer` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `paidAt` DATETIME(3) NULL,
    `paymentRef` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SalaryAdvance_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AdvanceDue` (
    `settlementId` VARCHAR(191) NULL,
    `id` VARCHAR(191) NOT NULL,
    `advanceId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `runId` VARCHAR(191) NULL,

    INDEX `AdvanceDue_employeeId_date_idx`(`employeeId`, `date`),
    UNIQUE INDEX `AdvanceDue_advanceId_date_key`(`advanceId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CashEntry` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `voucher` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `category` VARCHAR(191) NOT NULL,
    `purpose` TEXT NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `reviewer` VARCHAR(191) NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `note` TEXT NULL,

    UNIQUE INDEX `CashEntry_companyId_voucher_key`(`companyId`, `voucher`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `HRTask` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `assignedTo` VARCHAR(191) NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `due` DATE NOT NULL,
    `reminderAt` DATETIME(3) NULL,
    `priority` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'OPEN',
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `HRTask_companyId_status_idx`(`companyId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TaskComment` (
    `id` VARCHAR(191) NOT NULL,
    `taskId` VARCHAR(191) NOT NULL,
    `author` VARCHAR(191) NOT NULL,
    `body` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TaskComment_taskId_createdAt_idx`(`taskId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ExitCase` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `lastDay` DATE NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `preparedBy` VARCHAR(191) NOT NULL,
    `handover` JSON NOT NULL,
    `breakdown` JSON NOT NULL,
    `net` DECIMAL(14, 2) NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
    `reviewer` VARCHAR(191) NULL,
    `note` TEXT NULL,
    `paymentRef` VARCHAR(191) NULL,
    `paidAt` DATETIME(3) NULL,
    `paidOn` DATE NULL,

    INDEX `ExitCase_employeeId_lastDay_idx`(`employeeId`, `lastDay`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CompensationPolicy` (
    `id` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `expires` DATE NOT NULL,
    `terms` JSON NOT NULL,
    `proposedBy` VARCHAR(191) NOT NULL,
    `reviewedBy` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `note` TEXT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `CompensationPolicy_employeeId_date_idx`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SupplierInvoice` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `contractorId` VARCHAR(191) NOT NULL,
    `month` DATE NOT NULL,
    `number` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `taxable` DECIMAL(14, 2) NOT NULL,
    `gst` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `other` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `total` DECIMAL(14, 2) NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
    `preparedBy` VARCHAR(191) NOT NULL,
    `reviewedBy` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `note` TEXT NULL,
    `paymentRef` VARCHAR(191) NULL,
    `paidAt` DATETIME(3) NULL,
    `paidOn` DATE NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `SupplierInvoice_contractorId_month_idx`(`contractorId`, `month`),
    UNIQUE INDEX `SupplierInvoice_companyId_contractorId_month_number_key`(`companyId`, `contractorId`, `month`, `number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TaskAttachment` (
    `id` VARCHAR(191) NOT NULL,
    `taskId` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `filename` TEXT NOT NULL,
    `mime` VARCHAR(191) NOT NULL,
    `size` INTEGER NOT NULL,
    `encrypted` LONGBLOB NOT NULL,
    `uploadedBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TaskAttachment_taskId_createdAt_idx`(`taskId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `InvoiceReconciliation` (
    `id` VARCHAR(191) NOT NULL,
    `invoiceId` VARCHAR(191) NOT NULL,
    `workerId` VARCHAR(191) NOT NULL,
    `payslipId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `month` DATE NOT NULL,
    `grossPaid` DECIMAL(14, 2) NOT NULL,
    `employerCost` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `recordedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `InvoiceReconciliation_invoiceId_employeeId_key`(`invoiceId`, `employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `HourExtensionRequest` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `sessionEnd` DATETIME(3) NOT NULL,
    `requestedAt` DATETIME(3) NOT NULL,
    `requestedMinutes` INTEGER NOT NULL,
    `approvedMinutes` INTEGER NULL,
    `reason` TEXT NOT NULL,
    `category` ENUM('WEEKDAY', 'WEEK_OFF', 'HOLIDAY', 'NIGHT') NOT NULL DEFAULT 'WEEKDAY',
    `compOffMinutes` INTEGER NOT NULL DEFAULT 0,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `reviewerId` VARCHAR(191) NULL,
    `reviewNote` TEXT NULL,
    `reviewedAt` DATETIME(3) NULL,
    `attendanceId` VARCHAR(191) NULL,
    `overtimeLogId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `HourExtensionRequest_overtimeLogId_key`(`overtimeLogId`),
    INDEX `HourExtensionRequest_company_status_idx`(`companyId`, `status`),
    UNIQUE INDEX `HourExtensionRequest_employeeId_date_key`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `UserPlantAccess` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `UserPlantAccess_locationId_idx`(`locationId`),
    UNIQUE INDEX `UserPlantAccess_userId_locationId_key`(`userId`, `locationId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RolePermission` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `role` ENUM('ADMIN', 'HR', 'MANAGER', 'EMPLOYEE', 'CONTRACTOR') NOT NULL,
    `permission` VARCHAR(191) NOT NULL,
    `scope` ENUM('NONE', 'OWN', 'TEAM', 'PLANT', 'COMPANY') NOT NULL,
    `updatedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `RolePermission_companyId_role_permission_key`(`companyId`, `role`, `permission`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalPolicy` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `module` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `priority` INTEGER NOT NULL DEFAULT 100,
    `minAmount` DECIMAL(14, 2) NULL,
    `maxAmount` DECIMAL(14, 2) NULL,
    `minDays` DECIMAL(7, 2) NULL,
    `maxDays` DECIMAL(7, 2) NULL,
    `locationId` VARCHAR(191) NULL,
    `departmentId` VARCHAR(191) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ApprovalPolicy_companyId_module_isActive_idx`(`companyId`, `module`, `isActive`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalPolicyStep` (
    `id` VARCHAR(191) NOT NULL,
    `policyId` VARCHAR(191) NOT NULL,
    `level` INTEGER NOT NULL,
    `approverType` ENUM('REPORTING_MANAGER', 'SKIP_LEVEL_MANAGER', 'DEPARTMENT_HEAD', 'PLANT_HEAD', 'ROLE', 'USER') NOT NULL,
    `role` ENUM('ADMIN', 'HR', 'MANAGER', 'EMPLOYEE', 'CONTRACTOR') NULL,
    `userId` VARCHAR(191) NULL,
    `slaHours` INTEGER NULL,

    UNIQUE INDEX `ApprovalPolicyStep_policyId_level_key`(`policyId`, `level`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalRequest` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `module` VARCHAR(191) NOT NULL,
    `entityType` VARCHAR(191) NOT NULL,
    `entityId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `requesterUserId` VARCHAR(191) NULL,
    `subjectEmployeeId` VARCHAR(191) NULL,
    `policyId` VARCHAR(191) NULL,
    `stepsJson` JSON NOT NULL,
    `currentLevel` INTEGER NOT NULL DEFAULT 1,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `amount` DECIMAL(14, 2) NULL,
    `days` DECIMAL(7, 2) NULL,
    `locationId` VARCHAR(191) NULL,
    `dueAt` DATETIME(3) NULL,
    `decidedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `remindedAt` DATETIME(3) NULL,
    `escalatedAt` DATETIME(3) NULL,

    INDEX `ApprovalRequest_companyId_status_idx`(`companyId`, `status`),
    INDEX `ApprovalRequest_companyId_entityType_entityId_idx`(`companyId`, `entityType`, `entityId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalAction` (
    `id` VARCHAR(191) NOT NULL,
    `requestId` VARCHAR(191) NOT NULL,
    `level` INTEGER NOT NULL,
    `actorUserId` VARCHAR(191) NOT NULL,
    `onBehalfOf` VARCHAR(191) NULL,
    `decision` VARCHAR(191) NOT NULL,
    `comment` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ApprovalAction_requestId_idx`(`requestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApprovalDelegation` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `fromUserId` VARCHAR(191) NOT NULL,
    `toUserId` VARCHAR(191) NOT NULL,
    `module` VARCHAR(191) NULL,
    `startsOn` DATE NOT NULL,
    `endsOn` DATE NOT NULL,
    `reason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ApprovalDelegation_companyId_fromUserId_idx`(`companyId`, `fromUserId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StatutoryRule` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `state` VARCHAR(191) NULL,
    `effectiveFrom` DATE NOT NULL,
    `effectiveTo` DATE NULL,
    `payloadJson` JSON NOT NULL,
    `sourceRef` TEXT NOT NULL,
    `notes` TEXT NULL,
    `status` ENUM('DRAFT', 'REVIEWED', 'PUBLISHED', 'RETIRED') NOT NULL DEFAULT 'DRAFT',
    `version` INTEGER NOT NULL DEFAULT 1,
    `supersedesId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `reviewedById` VARCHAR(191) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `publishedById` VARCHAR(191) NULL,
    `publishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `StatutoryRule_companyId_kind_state_status_effectiveFrom_idx`(`companyId`, `kind`, `state`, `status`, `effectiveFrom`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Separation` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `type` ENUM('RESIGNATION', 'TERMINATION', 'RETIREMENT', 'ABSCONDING', 'END_OF_CONTRACT', 'DEATH', 'MUTUAL') NOT NULL,
    `stage` ENUM('REQUESTED', 'NOTICE', 'RELIEVED', 'CLOSED', 'WITHDRAWN') NOT NULL DEFAULT 'REQUESTED',
    `reason` TEXT NOT NULL,
    `requestedOn` DATE NOT NULL,
    `noticeDays` INTEGER NOT NULL DEFAULT 0,
    `noticeStart` DATE NULL,
    `expectedLastDay` DATE NULL,
    `actualLastDay` DATE NULL,
    `noticeWaivedDays` INTEGER NOT NULL DEFAULT 0,
    `absentSince` DATE NULL,
    `stepsJson` JSON NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `decidedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Separation_companyId_stage_idx`(`companyId`, `stage`),
    INDEX `Separation_employeeId_idx`(`employeeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `EmployeeStatusHistory` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `fromStatus` ENUM('ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED') NULL,
    `toStatus` ENUM('ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'EXITED') NOT NULL,
    `lifecycle` VARCHAR(191) NOT NULL,
    `effectiveOn` DATE NOT NULL,
    `reason` TEXT NULL,
    `changedById` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `EmployeeStatusHistory_employeeId_createdAt_idx`(`employeeId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PunchLog` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `deviceId` VARCHAR(191) NULL,
    `employeeId` VARCHAR(191) NULL,
    `employeeCode` VARCHAR(191) NULL,
    `punchedAt` DATETIME(3) NOT NULL,
    `direction` ENUM('IN', 'OUT', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    `source` ENUM('PWA', 'WEB', 'MOBILE_APP', 'BIOMETRIC', 'MANUAL', 'FACE_KIOSK') NOT NULL,
    `dedupeKey` VARCHAR(191) NOT NULL,
    `status` ENUM('PENDING', 'PROCESSED', 'DUPLICATE', 'UNMATCHED', 'IGNORED', 'ERROR') NOT NULL DEFAULT 'PENDING',
    `duplicateOfId` VARCHAR(191) NULL,
    `attendanceId` VARCHAR(191) NULL,
    `error` TEXT NULL,
    `importBatch` VARCHAR(191) NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `processedAt` DATETIME(3) NULL,

    INDEX `PunchLog_companyId_employeeId_punchedAt_idx`(`companyId`, `employeeId`, `punchedAt`),
    INDEX `PunchLog_companyId_status_punchedAt_idx`(`companyId`, `status`, `punchedAt`),
    UNIQUE INDEX `PunchLog_companyId_dedupeKey_key`(`companyId`, `dedupeKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AttendancePeriod` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `month` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `status` ENUM('OPEN', 'HR_PREPARED', 'DEPT_VERIFIED', 'LOCK_REQUESTED', 'LOCKED') NOT NULL DEFAULT 'OPEN',
    `preparedById` VARCHAR(191) NULL,
    `preparedAt` DATETIME(3) NULL,
    `verificationsJson` JSON NULL,
    `requestedById` VARCHAR(191) NULL,
    `requestedAt` DATETIME(3) NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `lockedById` VARCHAR(191) NULL,
    `lockedAt` DATETIME(3) NULL,
    `unlockCount` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `AttendancePeriod_companyId_month_idx`(`companyId`, `month`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AttendancePeriodEvent` (
    `id` VARCHAR(191) NOT NULL,
    `periodId` VARCHAR(191) NOT NULL,
    `action` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `departmentId` VARCHAR(191) NULL,
    `reason` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AttendancePeriodEvent_periodId_createdAt_idx`(`periodId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AttendanceCorrection` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `attendanceId` VARCHAR(191) NULL,
    `beforeJson` JSON NULL,
    `afterJson` JSON NOT NULL,
    `reason` TEXT NOT NULL,
    `correctedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AttendanceCorrection_companyId_date_idx`(`companyId`, `date`),
    INDEX `AttendanceCorrection_employeeId_date_idx`(`employeeId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ShiftRotation` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `patternJson` JSON NOT NULL,
    `cycleDays` INTEGER NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ShiftRotation_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RotationAssignment` (
    `id` VARCHAR(191) NOT NULL,
    `rotationId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `startDate` DATE NOT NULL,
    `endDate` DATE NULL,
    `offsetDays` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `RotationAssignment_employeeId_startDate_idx`(`employeeId`, `startDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PlantHoliday` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `isPaid` BOOLEAN NOT NULL DEFAULT true,

    INDEX `PlantHoliday_companyId_date_idx`(`companyId`, `date`),
    UNIQUE INDEX `PlantHoliday_locationId_date_key`(`locationId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SalaryIncrement` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `kind` ENUM('INCREMENT', 'PROMOTION', 'CORRECTION', 'RESTRUCTURE') NOT NULL DEFAULT 'INCREMENT',
    `effectiveFrom` DATE NOT NULL,
    `oldBasic` DECIMAL(12, 2) NOT NULL,
    `newBasic` DECIMAL(12, 2) NOT NULL,
    `oldStructureId` VARCHAR(191) NULL,
    `newStructureId` VARCHAR(191) NULL,
    `newDesignationId` VARCHAR(191) NULL,
    `percent` DECIMAL(7, 2) NULL,
    `reason` TEXT NOT NULL,
    `sourceRef` TEXT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'APPLIED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `appliedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SalaryIncrement_companyId_status_idx`(`companyId`, `status`),
    INDEX `SalaryIncrement_employeeId_effectiveFrom_idx`(`employeeId`, `effectiveFrom`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SalaryHold` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `month` VARCHAR(191) NOT NULL,
    `payslipId` VARCHAR(191) NULL,
    `reason` TEXT NOT NULL,
    `status` ENUM('PENDING', 'HELD', 'RELEASE_PENDING', 'RELEASED', 'REJECTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `holdApprovalId` VARCHAR(191) NULL,
    `releaseApprovalId` VARCHAR(191) NULL,
    `releaseReason` TEXT NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `releasedById` VARCHAR(191) NULL,
    `releasedAt` DATETIME(3) NULL,
    `paymentRef` VARCHAR(191) NULL,
    `paidOn` DATE NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SalaryHold_companyId_month_idx`(`companyId`, `month`),
    INDEX `SalaryHold_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LeaveEncashment` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `leaveTypeId` VARCHAR(191) NOT NULL,
    `context` VARCHAR(191) NOT NULL DEFAULT 'IN_SERVICE',
    `fy` VARCHAR(191) NULL,
    `days` DECIMAL(6, 2) NOT NULL,
    `ratePerDay` DECIMAL(12, 2) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `basisJson` JSON NOT NULL,
    `exitCaseId` VARCHAR(191) NULL,
    `payslipId` VARCHAR(191) NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'APPLIED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `LeaveEncashment_companyId_status_idx`(`companyId`, `status`),
    INDEX `LeaveEncashment_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StatutoryFiling` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `kind` ENUM('PF_ECR', 'ESI_RETURN', 'PT_RETURN', 'LWF_RETURN', 'TDS_24Q') NOT NULL,
    `period` VARCHAR(191) NOT NULL,
    `state` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `payrollRunId` VARCHAR(191) NULL,
    `fileName` TEXT NOT NULL,
    `content` LONGTEXT NOT NULL,
    `fileSha256` VARCHAR(191) NOT NULL,
    `rowCount` INTEGER NOT NULL,
    `totalsJson` JSON NOT NULL,
    `status` ENUM('GENERATED', 'FILED', 'PAID', 'SUPERSEDED') NOT NULL DEFAULT 'GENERATED',
    `challanRef` VARCHAR(191) NULL,
    `challanDate` DATE NULL,
    `amountPaid` DECIMAL(14, 2) NULL,
    `notes` TEXT NULL,
    `generatedById` VARCHAR(191) NOT NULL,
    `generatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `filedById` VARCHAR(191) NULL,
    `filedAt` DATETIME(3) NULL,

    INDEX `StatutoryFiling_companyId_kind_period_idx`(`companyId`, `kind`, `period`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TaxDeclaration` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `fy` VARCHAR(191) NOT NULL,
    `regime` ENUM('OLD', 'NEW') NOT NULL DEFAULT 'NEW',
    `status` ENUM('DRAFT', 'SUBMITTED', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'DRAFT',
    `itemsJson` JSON NOT NULL,
    `previousEmployerJson` JSON NULL,
    `declaredTotal` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `verifiedTotal` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `submittedAt` DATETIME(3) NULL,
    `verifiedById` VARCHAR(191) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `remarks` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `TaxDeclaration_companyId_fy_status_idx`(`companyId`, `fy`, `status`),
    UNIQUE INDEX `TaxDeclaration_employeeId_fy_key`(`employeeId`, `fy`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Form16` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `fy` VARCHAR(191) NOT NULL,
    `partADocumentId` VARCHAR(191) NULL,
    `partAUploadedAt` DATETIME(3) NULL,
    `certificateNo` VARCHAR(191) NULL,
    `partBJson` JSON NULL,
    `partBGeneratedAt` DATETIME(3) NULL,
    `status` ENUM('DRAFT', 'RELEASED', 'WITHDRAWN') NOT NULL DEFAULT 'DRAFT',
    `approvalRequestId` VARCHAR(191) NULL,
    `releasedById` VARCHAR(191) NULL,
    `releasedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Form16_companyId_fy_idx`(`companyId`, `fy`),
    UNIQUE INDEX `Form16_employeeId_fy_key`(`employeeId`, `fy`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `BenefitPlan` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `kind` ENUM('GROUP_HEALTH', 'GROUP_TERM', 'PERSONAL_ACCIDENT', 'SUPERANNUATION', 'OTHER') NOT NULL,
    `provider` VARCHAR(191) NULL,
    `policyNumber` VARCHAR(191) NULL,
    `sumInsured` DECIMAL(14, 2) NULL,
    `employeeMonthly` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `employerMonthly` DECIMAL(12, 2) NOT NULL DEFAULT 0,
    `coverFrom` DATE NOT NULL,
    `coverTo` DATE NULL,
    `deductViaPayroll` BOOLEAN NOT NULL DEFAULT true,
    `maxDependants` INTEGER NOT NULL DEFAULT 0,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `notes` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `BenefitPlan_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `BenefitEnrolment` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `planId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `status` ENUM('PENDING', 'ACTIVE', 'REJECTED', 'ENDED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `startsOn` DATE NOT NULL,
    `endsOn` DATE NULL,
    `dependantsJson` JSON NULL,
    `employeeMonthly` DECIMAL(12, 2) NOT NULL,
    `employerMonthly` DECIMAL(12, 2) NOT NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `decidedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `BenefitEnrolment_companyId_status_idx`(`companyId`, `status`),
    INDEX `BenefitEnrolment_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CanteenMeal` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `employeeRate` DECIMAL(10, 2) NOT NULL,
    `employerSubsidy` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    `effectiveFrom` DATE NOT NULL,
    `effectiveTo` DATE NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'APPLIED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `CanteenMeal_companyId_code_effectiveFrom_idx`(`companyId`, `code`, `effectiveFrom`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CanteenConsumption` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `mealId` VARCHAR(191) NOT NULL,
    `mealCode` VARCHAR(191) NOT NULL,
    `quantity` INTEGER NOT NULL DEFAULT 1,
    `rate` DECIMAL(10, 2) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `source` ENUM('MANUAL', 'IMPORT', 'DEVICE') NOT NULL DEFAULT 'MANUAL',
    `payslipId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `exitCaseId` VARCHAR(191) NULL,

    INDEX `CanteenConsumption_companyId_date_idx`(`companyId`, `date`),
    UNIQUE INDEX `CanteenConsumption_employeeId_date_mealCode_key`(`employeeId`, `date`, `mealCode`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `JobRequisition` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `title` TEXT NOT NULL,
    `departmentId` VARCHAR(191) NULL,
    `designationId` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `employmentType` ENUM('PERMANENT', 'CONTRACT', 'INTERN', 'TRAINEE') NOT NULL DEFAULT 'PERMANENT',
    `headcount` INTEGER NOT NULL DEFAULT 1,
    `reason` ENUM('REPLACEMENT', 'NEW_POSITION', 'EXPANSION', 'TEMPORARY', 'OTHER') NOT NULL,
    `reasonNote` TEXT NOT NULL,
    `replacesEmployeeId` VARCHAR(191) NULL,
    `budgetMonthlyMin` DECIMAL(12, 2) NULL,
    `budgetMonthlyMax` DECIMAL(12, 2) NULL,
    `neededBy` DATE NULL,
    `status` ENUM('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'FILLED', 'CLOSED') NOT NULL DEFAULT 'DRAFT',
    `approvalRequestId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `filledCount` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `JobRequisition_companyId_status_idx`(`companyId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Interview` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `applicationId` VARCHAR(191) NOT NULL,
    `round` INTEGER NOT NULL DEFAULT 1,
    `mode` VARCHAR(191) NOT NULL DEFAULT 'IN_PERSON',
    `scheduledAt` DATETIME(3) NOT NULL,
    `interviewerUserId` VARCHAR(191) NULL,
    `rating` INTEGER NULL,
    `feedback` TEXT NULL,
    `result` ENUM('PENDING', 'PASS', 'FAIL', 'HOLD', 'NO_SHOW') NOT NULL DEFAULT 'PENDING',
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Interview_applicationId_idx`(`applicationId`),
    INDEX `Interview_companyId_scheduledAt_idx`(`companyId`, `scheduledAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Offer` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `applicationId` VARCHAR(191) NOT NULL,
    `designationId` VARCHAR(191) NULL,
    `departmentId` VARCHAR(191) NULL,
    `locationId` VARCHAR(191) NULL,
    `structureId` VARCHAR(191) NULL,
    `basicMonthly` DECIMAL(12, 2) NOT NULL,
    `ctcAnnual` DECIMAL(14, 2) NOT NULL,
    `joiningDate` DATE NOT NULL,
    `expiresOn` DATE NOT NULL,
    `status` ENUM('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'SENT', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED', 'CONVERTED') NOT NULL DEFAULT 'DRAFT',
    `approvalRequestId` VARCHAR(191) NULL,
    `letterId` VARCHAR(191) NULL,
    `employeeId` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `declineReason` TEXT NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Offer_companyId_status_idx`(`companyId`, `status`),
    INDEX `Offer_applicationId_idx`(`applicationId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AppraisalCycle` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `periodFrom` DATE NOT NULL,
    `periodTo` DATE NOT NULL,
    `status` ENUM('DRAFT', 'OPEN', 'REVIEW', 'CALIBRATION', 'CLOSED') NOT NULL DEFAULT 'DRAFT',
    `weightageJson` JSON NOT NULL,
    `slabsJson` JSON NOT NULL,
    `selfReviewDue` DATE NULL,
    `managerReviewDue` DATE NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AppraisalCycle_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TrainingCertificate` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `programId` VARCHAR(191) NOT NULL,
    `assignmentId` VARCHAR(191) NULL,
    `sessionId` VARCHAR(191) NULL,
    `certificateNo` VARCHAR(191) NULL,
    `certifiedOn` DATE NOT NULL,
    `expiresOn` DATE NULL,
    `score` DECIMAL(5, 2) NULL,
    `documentId` VARCHAR(191) NULL,
    `issuedById` VARCHAR(191) NOT NULL,
    `supersededAt` DATETIME(3) NULL,
    `alertedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TrainingCertificate_companyId_expiresOn_idx`(`companyId`, `expiresOn`),
    INDEX `TrainingCertificate_employeeId_programId_idx`(`employeeId`, `programId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TrainingSession` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `programId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `startsAt` DATETIME(3) NOT NULL,
    `endsAt` DATETIME(3) NOT NULL,
    `venue` TEXT NULL,
    `trainer` TEXT NULL,
    `capacity` INTEGER NOT NULL DEFAULT 30,
    `status` VARCHAR(191) NOT NULL DEFAULT 'SCHEDULED',
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `TrainingSession_companyId_startsAt_idx`(`companyId`, `startsAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AssetRecovery` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `assetId` VARCHAR(191) NOT NULL,
    `assignmentId` VARCHAR(191) NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `exitCaseId` VARCHAR(191) NULL,
    `reason` TEXT NOT NULL,
    `serviceMonths` INTEGER NOT NULL,
    `bookValue` DECIMAL(12, 2) NOT NULL,
    `conditionFactor` DECIMAL(5, 2) NOT NULL,
    `proposedAmount` DECIMAL(12, 2) NOT NULL,
    `approvedAmount` DECIMAL(12, 2) NULL,
    `workingJson` JSON NOT NULL,
    `note` TEXT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'RECOVERED', 'WAIVED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `requestedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `AssetRecovery_companyId_status_idx`(`companyId`, `status`),
    INDEX `AssetRecovery_employeeId_status_idx`(`employeeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DisciplinaryCase` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `caseNo` VARCHAR(191) NOT NULL,
    `category` VARCHAR(191) NOT NULL,
    `severity` VARCHAR(191) NOT NULL DEFAULT 'MINOR',
    `incidentDate` DATE NOT NULL,
    `description` TEXT NOT NULL,
    `witnessesJson` JSON NULL,
    `status` ENUM('OPEN', 'SHOW_CAUSE', 'ENQUIRY', 'DECISION_PENDING', 'DECIDED', 'APPEALED', 'CLOSED', 'WITHDRAWN') NOT NULL DEFAULT 'OPEN',
    `proposedAction` ENUM('NONE', 'VERBAL_WARNING', 'WRITTEN_WARNING', 'FINE', 'SUSPENSION', 'DEMOTION', 'TERMINATION') NULL,
    `action` ENUM('NONE', 'VERBAL_WARNING', 'WRITTEN_WARNING', 'FINE', 'SUSPENSION', 'DEMOTION', 'TERMINATION') NULL,
    `actionFrom` DATE NULL,
    `actionTo` DATE NULL,
    `fineAmount` DECIMAL(10, 2) NULL,
    `decisionNote` TEXT NULL,
    `approvalRequestId` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `decidedById` VARCHAR(191) NULL,
    `decidedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `DisciplinaryCase_employeeId_status_idx`(`employeeId`, `status`),
    UNIQUE INDEX `DisciplinaryCase_companyId_caseNo_key`(`companyId`, `caseNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DisciplinaryEvent` (
    `id` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `on` DATE NOT NULL,
    `note` TEXT NULL,
    `letterId` VARCHAR(191) NULL,
    `documentId` VARCHAR(191) NULL,
    `byUserId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `DisciplinaryEvent_caseId_idx`(`caseId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `DisciplinaryAppeal` (
    `id` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `filedOn` DATE NOT NULL,
    `grounds` TEXT NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
    `decision` TEXT NULL,
    `newAction` ENUM('NONE', 'VERBAL_WARNING', 'WRITTEN_WARNING', 'FINE', 'SUSPENSION', 'DEMOTION', 'TERMINATION') NULL,
    `decidedById` VARCHAR(191) NULL,
    `decidedOn` DATE NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `DisciplinaryAppeal_caseId_idx`(`caseId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `LetterTemplate` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `subject` TEXT NOT NULL,
    `body` LONGTEXT NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `version` INTEGER NOT NULL DEFAULT 1,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `LetterTemplate_companyId_kind_name_key`(`companyId`, `kind`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `IssuedLetter` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `templateId` VARCHAR(191) NULL,
    `kind` VARCHAR(191) NOT NULL,
    `refNo` VARCHAR(191) NOT NULL,
    `subject` TEXT NOT NULL,
    `body` LONGTEXT NOT NULL,
    `employeeId` VARCHAR(191) NULL,
    `recipient` TEXT NULL,
    `entityType` VARCHAR(191) NULL,
    `entityId` VARCHAR(191) NULL,
    `issuedOn` DATE NOT NULL,
    `issuedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `IssuedLetter_entityType_entityId_idx`(`entityType`, `entityId`),
    UNIQUE INDEX `IssuedLetter_companyId_refNo_key`(`companyId`, `refNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Visitor` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(191) NOT NULL,
    `organisation` TEXT NULL,
    `idType` VARCHAR(191) NULL,
    `idNumberLast4` VARCHAR(191) NULL,
    `photoDocumentId` VARCHAR(191) NULL,
    `blacklisted` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Visitor_companyId_phone_idx`(`companyId`, `phone`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `VisitorPass` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NOT NULL,
    `visitorId` VARCHAR(191) NOT NULL,
    `hostEmployeeId` VARCHAR(191) NOT NULL,
    `passNo` VARCHAR(191) NOT NULL,
    `purpose` TEXT NOT NULL,
    `expectedAt` DATETIME(3) NOT NULL,
    `validTo` DATETIME(3) NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'EXPIRED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `safetyBriefed` BOOLEAN NOT NULL DEFAULT false,
    `itemsJson` JSON NULL,
    `checkInAt` DATETIME(3) NULL,
    `checkOutAt` DATETIME(3) NULL,
    `checkedInById` VARCHAR(191) NULL,
    `checkedOutById` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `VisitorPass_companyId_locationId_status_idx`(`companyId`, `locationId`, `status`),
    UNIQUE INDEX `VisitorPass_companyId_passNo_key`(`companyId`, `passNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `VehiclePass` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NOT NULL,
    `passNo` VARCHAR(191) NOT NULL,
    `vehicleNo` VARCHAR(191) NOT NULL,
    `vehicleType` VARCHAR(191) NOT NULL,
    `driverName` VARCHAR(191) NOT NULL,
    `driverPhone` VARCHAR(191) NULL,
    `transporter` VARCHAR(191) NULL,
    `purpose` TEXT NOT NULL,
    `materialJson` JSON NULL,
    `expectedAt` DATETIME(3) NOT NULL,
    `status` ENUM('PENDING', 'APPROVED', 'REJECTED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'EXPIRED') NOT NULL DEFAULT 'PENDING',
    `approvalRequestId` VARCHAR(191) NULL,
    `inAt` DATETIME(3) NULL,
    `outAt` DATETIME(3) NULL,
    `inWeightKg` DECIMAL(12, 2) NULL,
    `outWeightKg` DECIMAL(12, 2) NULL,
    `checkedInById` VARCHAR(191) NULL,
    `checkedOutById` VARCHAR(191) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `VehiclePass_companyId_locationId_status_idx`(`companyId`, `locationId`, `status`),
    UNIQUE INDEX `VehiclePass_companyId_passNo_key`(`companyId`, `passNo`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ContractorLicence` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `contractorId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `number` VARCHAR(191) NOT NULL,
    `locationId` VARCHAR(191) NULL,
    `issuedOn` DATE NULL,
    `validTo` DATE NULL,
    `maxWorkers` INTEGER NULL,
    `documentId` VARCHAR(191) NULL,
    `verifiedById` VARCHAR(191) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `alertedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ContractorLicence_companyId_validTo_idx`(`companyId`, `validTo`),
    INDEX `ContractorLicence_contractorId_idx`(`contractorId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ContractorChallan` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `contractorId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `month` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(14, 2) NOT NULL,
    `workerCount` INTEGER NOT NULL,
    `challanRef` VARCHAR(191) NOT NULL,
    `paidOn` DATE NOT NULL,
    `documentId` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'SUBMITTED',
    `verifiedById` VARCHAR(191) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `remarks` TEXT NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ContractorChallan_companyId_month_idx`(`companyId`, `month`),
    UNIQUE INDEX `ContractorChallan_contractorId_kind_month_key`(`contractorId`, `kind`, `month`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ScheduledJobRun` (
    `id` VARCHAR(191) NOT NULL,
    `job` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NULL,
    `status` ENUM('RUNNING', 'SUCCESS', 'FAILED', 'SKIPPED') NOT NULL DEFAULT 'RUNNING',
    `triggeredBy` VARCHAR(191) NOT NULL DEFAULT 'CRON',
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `finishedAt` DATETIME(3) NULL,
    `resultJson` JSON NULL,
    `error` TEXT NULL,

    INDEX `ScheduledJobRun_job_startedAt_idx`(`job`, `startedAt`),
    INDEX `ScheduledJobRun_companyId_startedAt_idx`(`companyId`, `startedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SavedReport` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `dataset` VARCHAR(191) NOT NULL,
    `configJson` JSON NOT NULL,
    `sharedRoles` JSON NOT NULL,
    `frequency` ENUM('NONE', 'DAILY', 'WEEKLY', 'MONTHLY') NOT NULL DEFAULT 'NONE',
    `scheduleDay` INTEGER NULL,
    `recipientIds` JSON NOT NULL,
    `lastRunAt` DATETIME(3) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `SavedReport_companyId_name_key`(`companyId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ReportSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `reportId` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `runById` VARCHAR(191) NOT NULL,
    `rowCount` INTEGER NOT NULL,
    `content` LONGTEXT NOT NULL,
    `generatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,

    INDEX `ReportSnapshot_reportId_generatedAt_idx`(`reportId`, `generatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `FineRecovery` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `caseId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `payslipId` VARCHAR(191) NULL,
    `exitCaseId` VARCHAR(191) NULL,
    `amount` DECIMAL(10, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `FineRecovery_companyId_employeeId_idx`(`companyId`, `employeeId`),
    UNIQUE INDEX `FineRecovery_caseId_payslipId_key`(`caseId`, `payslipId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CompOffCredit` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `leaveTypeId` VARCHAR(191) NOT NULL,
    `sourceId` VARCHAR(191) NULL,
    `earnedOn` DATE NOT NULL,
    `expiresOn` DATE NULL,
    `days` DECIMAL(6, 2) NOT NULL,
    `usedDays` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `expiredDays` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `CompOffCredit_employeeId_leaveTypeId_expiresOn_idx`(`employeeId`, `leaveTypeId`, `expiresOn`),
    INDEX `CompOffCredit_companyId_expiresOn_idx`(`companyId`, `expiresOn`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Company` ADD CONSTRAINT `Company_createdByPlatformAdminId_fkey` FOREIGN KEY (`createdByPlatformAdminId`) REFERENCES `PlatformAdmin`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Company` ADD CONSTRAINT `Company_platformPlanId_fkey` FOREIGN KEY (`platformPlanId`) REFERENCES `PlatformPlan`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PlatformAuditLog` ADD CONSTRAINT `PlatformAuditLog_adminId_fkey` FOREIGN KEY (`adminId`) REFERENCES `PlatformAdmin`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompanySettings` ADD CONSTRAINT `CompanySettings_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `User` ADD CONSTRAINT `User_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Department` ADD CONSTRAINT `Department_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Department` ADD CONSTRAINT `Department_parentDepartmentId_fkey` FOREIGN KEY (`parentDepartmentId`) REFERENCES `Department`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Department` ADD CONSTRAINT `Department_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Designation` ADD CONSTRAINT `Designation_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Location` ADD CONSTRAINT `Location_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_departmentId_fkey` FOREIGN KEY (`departmentId`) REFERENCES `Department`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_designationId_fkey` FOREIGN KEY (`designationId`) REFERENCES `Designation`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_managerId_fkey` FOREIGN KEY (`managerId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Employee` ADD CONSTRAINT `Employee_defaultShiftId_fkey` FOREIGN KEY (`defaultShiftId`) REFERENCES `ShiftType`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftType` ADD CONSTRAINT `ShiftType_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftType` ADD CONSTRAINT `ShiftType_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftAssignment` ADD CONSTRAINT `ShiftAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftAssignment` ADD CONSTRAINT `ShiftAssignment_shiftTypeId_fkey` FOREIGN KEY (`shiftTypeId`) REFERENCES `ShiftType`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftSwapRequest` ADD CONSTRAINT `ShiftSwapRequest_requesterId_fkey` FOREIGN KEY (`requesterId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftSwapRequest` ADD CONSTRAINT `ShiftSwapRequest_targetId_fkey` FOREIGN KEY (`targetId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftSwapRequest` ADD CONSTRAINT `ShiftSwapRequest_assignmentId_fkey` FOREIGN KEY (`assignmentId`) REFERENCES `ShiftAssignment`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_siteAssignmentId_fkey` FOREIGN KEY (`siteAssignmentId`) REFERENCES `SiteAssignment`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_shiftTypeId_fkey` FOREIGN KEY (`shiftTypeId`) REFERENCES `ShiftType`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_punchInSlipId_fkey` FOREIGN KEY (`punchInSlipId`) REFERENCES `PunchVerification`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceRecord` ADD CONSTRAINT `AttendanceRecord_punchOutSlipId_fkey` FOREIGN KEY (`punchOutSlipId`) REFERENCES `PunchVerification`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FaceTemplate` ADD CONSTRAINT `FaceTemplate_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FaceTemplate` ADD CONSTRAINT `FaceTemplate_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FaceAttempt` ADD CONSTRAINT `FaceAttempt_templateId_fkey` FOREIGN KEY (`templateId`) REFERENCES `FaceTemplate`(`templateId`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WebAuthnCredential` ADD CONSTRAINT `WebAuthnCredential_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PunchDevice` ADD CONSTRAINT `PunchDevice_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PunchDevice` ADD CONSTRAINT `PunchDevice_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RegularizationRequest` ADD CONSTRAINT `RegularizationRequest_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Holiday` ADD CONSTRAINT `Holiday_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OvertimeLog` ADD CONSTRAINT `OvertimeLog_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OvertimeLog` ADD CONSTRAINT `OvertimeLog_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OvertimeLog` ADD CONSTRAINT `OvertimeLog_shiftTypeId_fkey` FOREIGN KEY (`shiftTypeId`) REFERENCES `ShiftType`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OvertimeLog` ADD CONSTRAINT `OvertimeLog_payslipId_fkey` FOREIGN KEY (`payslipId`) REFERENCES `Payslip`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveType` ADD CONSTRAINT `LeaveType_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveBalance` ADD CONSTRAINT `LeaveBalance_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveBalance` ADD CONSTRAINT `LeaveBalance_leaveTypeId_fkey` FOREIGN KEY (`leaveTypeId`) REFERENCES `LeaveType`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveRequest` ADD CONSTRAINT `LeaveRequest_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveRequest` ADD CONSTRAINT `LeaveRequest_leaveTypeId_fkey` FOREIGN KEY (`leaveTypeId`) REFERENCES `LeaveType`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveRequest` ADD CONSTRAINT `LeaveRequest_reviewerId_fkey` FOREIGN KEY (`reviewerId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryStructure` ADD CONSTRAINT `SalaryStructure_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeSalary` ADD CONSTRAINT `EmployeeSalary_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeSalary` ADD CONSTRAINT `EmployeeSalary_structureId_fkey` FOREIGN KEY (`structureId`) REFERENCES `SalaryStructure`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PayrollRun` ADD CONSTRAINT `PayrollRun_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Payslip` ADD CONSTRAINT `Payslip_payrollRunId_fkey` FOREIGN KEY (`payrollRunId`) REFERENCES `PayrollRun`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Payslip` ADD CONSTRAINT `Payslip_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Payslip` ADD CONSTRAINT `Payslip_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobOpening` ADD CONSTRAINT `JobOpening_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobOpening` ADD CONSTRAINT `JobOpening_requisitionId_fkey` FOREIGN KEY (`requisitionId`) REFERENCES `JobRequisition`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobApplication` ADD CONSTRAINT `JobApplication_openingId_fkey` FOREIGN KEY (`openingId`) REFERENCES `JobOpening`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Skill` ADD CONSTRAINT `Skill_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeSkill` ADD CONSTRAINT `EmployeeSkill_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeSkill` ADD CONSTRAINT `EmployeeSkill_skillId_fkey` FOREIGN KEY (`skillId`) REFERENCES `Skill`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingProgram` ADD CONSTRAINT `TrainingProgram_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingAssignment` ADD CONSTRAINT `TrainingAssignment_programId_fkey` FOREIGN KEY (`programId`) REFERENCES `TrainingProgram`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingAssignment` ADD CONSTRAINT `TrainingAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ExpenseClaim` ADD CONSTRAINT `ExpenseClaim_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AssetAssignment` ADD CONSTRAINT `AssetAssignment_assetId_fkey` FOREIGN KEY (`assetId`) REFERENCES `Asset`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AssetAssignment` ADD CONSTRAINT `AssetAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Contractor` ADD CONSTRAINT `Contractor_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Contractor` ADD CONSTRAINT `Contractor_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorWorker` ADD CONSTRAINT `ContractorWorker_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorWorker` ADD CONSTRAINT `ContractorWorker_contractorId_fkey` FOREIGN KEY (`contractorId`) REFERENCES `Contractor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SafetyIncident` ADD CONSTRAINT `SafetyIncident_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SafetyIncident` ADD CONSTRAINT `SafetyIncident_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SafetyIncident` ADD CONSTRAINT `SafetyIncident_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SafetyIncident` ADD CONSTRAINT `SafetyIncident_injuredEmployeeId_fkey` FOREIGN KEY (`injuredEmployeeId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PPEIssue` ADD CONSTRAINT `PPEIssue_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Announcement` ADD CONSTRAINT `Announcement_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Announcement` ADD CONSTRAINT `Announcement_departmentId_fkey` FOREIGN KEY (`departmentId`) REFERENCES `Department`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Notification` ADD CONSTRAINT `Notification_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PushSubscription` ADD CONSTRAINT `PushSubscription_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Document` ADD CONSTRAINT `Document_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Document` ADD CONSTRAINT `Document_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AuditLog` ADD CONSTRAINT `AuditLog_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Client` ADD CONSTRAINT `Client_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Invoice` ADD CONSTRAINT `Invoice_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Invoice` ADD CONSTRAINT `Invoice_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoiceLine` ADD CONSTRAINT `InvoiceLine_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `Invoice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TallySyncLog` ADD CONSTRAINT `TallySyncLog_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LateAdjustment` ADD CONSTRAINT `LateAdjustment_employeeId_date_fkey` FOREIGN KEY (`employeeId`, `date`) REFERENCES `AttendanceRecord`(`employeeId`, `date`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryRevision` ADD CONSTRAINT `SalaryRevision_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WorkSite` ADD CONSTRAINT `WorkSite_clientId_fkey` FOREIGN KEY (`clientId`) REFERENCES `Client`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SiteAssignment` ADD CONSTRAINT `SiteAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SiteAssignment` ADD CONSTRAINT `SiteAssignment_siteId_fkey` FOREIGN KEY (`siteId`) REFERENCES `WorkSite`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SiteAssignment` ADD CONSTRAINT `SiteAssignment_shiftId_fkey` FOREIGN KEY (`shiftId`) REFERENCES `ShiftType`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `GatePass` ADD CONSTRAINT `GatePass_employeeId_date_fkey` FOREIGN KEY (`employeeId`, `date`) REFERENCES `AttendanceRecord`(`employeeId`, `date`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryAdvance` ADD CONSTRAINT `SalaryAdvance_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AdvanceDue` ADD CONSTRAINT `AdvanceDue_settlementId_fkey` FOREIGN KEY (`settlementId`) REFERENCES `ExitCase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AdvanceDue` ADD CONSTRAINT `AdvanceDue_advanceId_fkey` FOREIGN KEY (`advanceId`) REFERENCES `SalaryAdvance`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AdvanceDue` ADD CONSTRAINT `AdvanceDue_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `PayrollRun`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CashEntry` ADD CONSTRAINT `CashEntry_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `HRTask` ADD CONSTRAINT `HRTask_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TaskComment` ADD CONSTRAINT `TaskComment_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `HRTask`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ExitCase` ADD CONSTRAINT `ExitCase_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompensationPolicy` ADD CONSTRAINT `CompensationPolicy_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SupplierInvoice` ADD CONSTRAINT `SupplierInvoice_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SupplierInvoice` ADD CONSTRAINT `SupplierInvoice_contractorId_fkey` FOREIGN KEY (`contractorId`) REFERENCES `Contractor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TaskAttachment` ADD CONSTRAINT `TaskAttachment_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `HRTask`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InvoiceReconciliation` ADD CONSTRAINT `InvoiceReconciliation_invoiceId_fkey` FOREIGN KEY (`invoiceId`) REFERENCES `SupplierInvoice`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `HourExtensionRequest` ADD CONSTRAINT `HourExtensionRequest_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `HourExtensionRequest` ADD CONSTRAINT `HourExtensionRequest_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `HourExtensionRequest` ADD CONSTRAINT `HourExtensionRequest_attendanceId_fkey` FOREIGN KEY (`attendanceId`) REFERENCES `AttendanceRecord`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `UserPlantAccess` ADD CONSTRAINT `UserPlantAccess_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `UserPlantAccess` ADD CONSTRAINT `UserPlantAccess_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RolePermission` ADD CONSTRAINT `RolePermission_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalPolicy` ADD CONSTRAINT `ApprovalPolicy_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalPolicyStep` ADD CONSTRAINT `ApprovalPolicyStep_policyId_fkey` FOREIGN KEY (`policyId`) REFERENCES `ApprovalPolicy`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalRequest` ADD CONSTRAINT `ApprovalRequest_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalRequest` ADD CONSTRAINT `ApprovalRequest_policyId_fkey` FOREIGN KEY (`policyId`) REFERENCES `ApprovalPolicy`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalAction` ADD CONSTRAINT `ApprovalAction_requestId_fkey` FOREIGN KEY (`requestId`) REFERENCES `ApprovalRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApprovalDelegation` ADD CONSTRAINT `ApprovalDelegation_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StatutoryRule` ADD CONSTRAINT `StatutoryRule_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Separation` ADD CONSTRAINT `Separation_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Separation` ADD CONSTRAINT `Separation_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeStatusHistory` ADD CONSTRAINT `EmployeeStatusHistory_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `EmployeeStatusHistory` ADD CONSTRAINT `EmployeeStatusHistory_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PunchLog` ADD CONSTRAINT `PunchLog_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PunchLog` ADD CONSTRAINT `PunchLog_deviceId_fkey` FOREIGN KEY (`deviceId`) REFERENCES `PunchDevice`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PunchLog` ADD CONSTRAINT `PunchLog_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendancePeriod` ADD CONSTRAINT `AttendancePeriod_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendancePeriodEvent` ADD CONSTRAINT `AttendancePeriodEvent_periodId_fkey` FOREIGN KEY (`periodId`) REFERENCES `AttendancePeriod`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AttendanceCorrection` ADD CONSTRAINT `AttendanceCorrection_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ShiftRotation` ADD CONSTRAINT `ShiftRotation_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RotationAssignment` ADD CONSTRAINT `RotationAssignment_rotationId_fkey` FOREIGN KEY (`rotationId`) REFERENCES `ShiftRotation`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RotationAssignment` ADD CONSTRAINT `RotationAssignment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PlantHoliday` ADD CONSTRAINT `PlantHoliday_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `PlantHoliday` ADD CONSTRAINT `PlantHoliday_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryIncrement` ADD CONSTRAINT `SalaryIncrement_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryIncrement` ADD CONSTRAINT `SalaryIncrement_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryHold` ADD CONSTRAINT `SalaryHold_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryHold` ADD CONSTRAINT `SalaryHold_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SalaryHold` ADD CONSTRAINT `SalaryHold_payslipId_fkey` FOREIGN KEY (`payslipId`) REFERENCES `Payslip`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveEncashment` ADD CONSTRAINT `LeaveEncashment_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveEncashment` ADD CONSTRAINT `LeaveEncashment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveEncashment` ADD CONSTRAINT `LeaveEncashment_leaveTypeId_fkey` FOREIGN KEY (`leaveTypeId`) REFERENCES `LeaveType`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveEncashment` ADD CONSTRAINT `LeaveEncashment_exitCaseId_fkey` FOREIGN KEY (`exitCaseId`) REFERENCES `ExitCase`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LeaveEncashment` ADD CONSTRAINT `LeaveEncashment_payslipId_fkey` FOREIGN KEY (`payslipId`) REFERENCES `Payslip`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StatutoryFiling` ADD CONSTRAINT `StatutoryFiling_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StatutoryFiling` ADD CONSTRAINT `StatutoryFiling_payrollRunId_fkey` FOREIGN KEY (`payrollRunId`) REFERENCES `PayrollRun`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TaxDeclaration` ADD CONSTRAINT `TaxDeclaration_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TaxDeclaration` ADD CONSTRAINT `TaxDeclaration_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Form16` ADD CONSTRAINT `Form16_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Form16` ADD CONSTRAINT `Form16_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BenefitPlan` ADD CONSTRAINT `BenefitPlan_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BenefitEnrolment` ADD CONSTRAINT `BenefitEnrolment_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BenefitEnrolment` ADD CONSTRAINT `BenefitEnrolment_planId_fkey` FOREIGN KEY (`planId`) REFERENCES `BenefitPlan`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BenefitEnrolment` ADD CONSTRAINT `BenefitEnrolment_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenMeal` ADD CONSTRAINT `CanteenMeal_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenMeal` ADD CONSTRAINT `CanteenMeal_locationId_fkey` FOREIGN KEY (`locationId`) REFERENCES `Location`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenConsumption` ADD CONSTRAINT `CanteenConsumption_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenConsumption` ADD CONSTRAINT `CanteenConsumption_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenConsumption` ADD CONSTRAINT `CanteenConsumption_mealId_fkey` FOREIGN KEY (`mealId`) REFERENCES `CanteenMeal`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenConsumption` ADD CONSTRAINT `CanteenConsumption_payslipId_fkey` FOREIGN KEY (`payslipId`) REFERENCES `Payslip`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CanteenConsumption` ADD CONSTRAINT `CanteenConsumption_exitCaseId_fkey` FOREIGN KEY (`exitCaseId`) REFERENCES `ExitCase`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `JobRequisition` ADD CONSTRAINT `JobRequisition_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Interview` ADD CONSTRAINT `Interview_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Interview` ADD CONSTRAINT `Interview_applicationId_fkey` FOREIGN KEY (`applicationId`) REFERENCES `JobApplication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Offer` ADD CONSTRAINT `Offer_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Offer` ADD CONSTRAINT `Offer_applicationId_fkey` FOREIGN KEY (`applicationId`) REFERENCES `JobApplication`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AppraisalCycle` ADD CONSTRAINT `AppraisalCycle_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingCertificate` ADD CONSTRAINT `TrainingCertificate_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingCertificate` ADD CONSTRAINT `TrainingCertificate_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TrainingSession` ADD CONSTRAINT `TrainingSession_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AssetRecovery` ADD CONSTRAINT `AssetRecovery_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AssetRecovery` ADD CONSTRAINT `AssetRecovery_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DisciplinaryCase` ADD CONSTRAINT `DisciplinaryCase_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DisciplinaryCase` ADD CONSTRAINT `DisciplinaryCase_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DisciplinaryEvent` ADD CONSTRAINT `DisciplinaryEvent_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `DisciplinaryCase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `DisciplinaryAppeal` ADD CONSTRAINT `DisciplinaryAppeal_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `DisciplinaryCase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `LetterTemplate` ADD CONSTRAINT `LetterTemplate_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `IssuedLetter` ADD CONSTRAINT `IssuedLetter_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `IssuedLetter` ADD CONSTRAINT `IssuedLetter_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Visitor` ADD CONSTRAINT `Visitor_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `VisitorPass` ADD CONSTRAINT `VisitorPass_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `VisitorPass` ADD CONSTRAINT `VisitorPass_visitorId_fkey` FOREIGN KEY (`visitorId`) REFERENCES `Visitor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `VehiclePass` ADD CONSTRAINT `VehiclePass_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorLicence` ADD CONSTRAINT `ContractorLicence_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorLicence` ADD CONSTRAINT `ContractorLicence_contractorId_fkey` FOREIGN KEY (`contractorId`) REFERENCES `Contractor`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorChallan` ADD CONSTRAINT `ContractorChallan_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ContractorChallan` ADD CONSTRAINT `ContractorChallan_contractorId_fkey` FOREIGN KEY (`contractorId`) REFERENCES `Contractor`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SavedReport` ADD CONSTRAINT `SavedReport_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ReportSnapshot` ADD CONSTRAINT `ReportSnapshot_reportId_fkey` FOREIGN KEY (`reportId`) REFERENCES `SavedReport`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FineRecovery` ADD CONSTRAINT `FineRecovery_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FineRecovery` ADD CONSTRAINT `FineRecovery_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `DisciplinaryCase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FineRecovery` ADD CONSTRAINT `FineRecovery_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FineRecovery` ADD CONSTRAINT `FineRecovery_payslipId_fkey` FOREIGN KEY (`payslipId`) REFERENCES `Payslip`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `FineRecovery` ADD CONSTRAINT `FineRecovery_exitCaseId_fkey` FOREIGN KEY (`exitCaseId`) REFERENCES `ExitCase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompOffCredit` ADD CONSTRAINT `CompOffCredit_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompOffCredit` ADD CONSTRAINT `CompOffCredit_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `CompOffCredit` ADD CONSTRAINT `CompOffCredit_leaveTypeId_fkey` FOREIGN KEY (`leaveTypeId`) REFERENCES `LeaveType`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

