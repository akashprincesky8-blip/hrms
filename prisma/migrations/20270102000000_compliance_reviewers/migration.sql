-- Administrators designated (in Settings -> Permissions) to approve Indian compensation schedules.
ALTER TABLE `CompanySettings` ADD COLUMN `complianceReviewerIds` JSON NULL;
