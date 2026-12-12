-- Labour-provider module:
--  * the platform administrator decides per organization whether the module is
--    part of its product (`Company.modulesJson`), and
--  * a labour provider gets its own login (`Role.CONTRACTOR`) bound to exactly
--    one `Contractor` row, so it can only ever see its own workers.

-- New role value used by provider logins.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CONTRACTOR';

ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "modulesJson" JSONB;

ALTER TABLE "Contractor" ADD COLUMN IF NOT EXISTS "userId" TEXT;
ALTER TABLE "Contractor" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX IF NOT EXISTS "Contractor_userId_key" ON "Contractor"("userId");
CREATE INDEX IF NOT EXISTS "Contractor_companyId_isActive_idx" ON "Contractor"("companyId", "isActive");

ALTER TABLE "Contractor" DROP CONSTRAINT IF EXISTS "Contractor_userId_fkey";
ALTER TABLE "Contractor" ADD CONSTRAINT "Contractor_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
