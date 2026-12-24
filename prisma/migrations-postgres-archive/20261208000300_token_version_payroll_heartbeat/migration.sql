-- Session token versioning (revoke JWTs on password change/reset),
-- PayrollRun heartbeat for stale PROCESSING detection, and removal of the
-- unused ShiftType.otMultiplier column (OT rates live in company rules).

ALTER TABLE "User"
  ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "PayrollRun"
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "ShiftType"
  DROP COLUMN IF EXISTS "otMultiplier";
