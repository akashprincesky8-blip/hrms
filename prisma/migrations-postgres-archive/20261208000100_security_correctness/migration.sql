-- Security/correctness fields introduced after the baseline.
ALTER TYPE "PayrollStatus" ADD VALUE IF NOT EXISTS 'FAILED';

ALTER TABLE "CompanySettings"
  ADD COLUMN "enforceGeoFence" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "User"
  ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE "Employee"
  ADD COLUMN "dateOfLeaving" DATE;

ALTER TABLE "Employee" DROP CONSTRAINT IF EXISTS "Employee_email_key";
DROP INDEX IF EXISTS "Employee_email_key";
CREATE UNIQUE INDEX "Employee_companyId_email_key" ON "Employee" ("companyId", "email");
