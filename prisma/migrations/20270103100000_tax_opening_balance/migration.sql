-- Salary and tax this company already paid an employee in a financial year
-- before its payroll ran in this system (entered by HR; read by the TDS
-- projection). Additive: a new table only.
CREATE TABLE `TaxOpeningBalance` (
    `id` VARCHAR(191) NOT NULL,
    `companyId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NOT NULL,
    `fy` VARCHAR(191) NOT NULL,
    `throughMonth` VARCHAR(191) NOT NULL,
    `taxableSalary` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `tds` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `employeePf` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `professionalTax` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `note` TEXT NULL,
    `updatedById` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `TaxOpeningBalance_companyId_fy_idx`(`companyId`, `fy`),
    UNIQUE INDEX `TaxOpeningBalance_employeeId_fy_key`(`employeeId`, `fy`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `TaxOpeningBalance` ADD CONSTRAINT `TaxOpeningBalance_companyId_fkey` FOREIGN KEY (`companyId`) REFERENCES `Company`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `TaxOpeningBalance` ADD CONSTRAINT `TaxOpeningBalance_employeeId_fkey` FOREIGN KEY (`employeeId`) REFERENCES `Employee`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
