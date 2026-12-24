-- Presence verification: face templates, device passkeys, kiosk devices,
-- single-use punch slips and optional seconds precision on corrections.
ALTER TYPE "AttendanceSource" ADD VALUE IF NOT EXISTS 'FACE_KIOSK';
ALTER TABLE "CompanySettings" ADD COLUMN "biometricJson" JSONB;
ALTER TABLE "AttendanceRecord"
  ADD COLUMN "biometricJson" JSONB,
  ADD COLUMN "webauthnJson" JSONB,
  ADD COLUMN "presenceMethod" TEXT,
  ADD COLUMN "punchInSlipId" TEXT UNIQUE,
  ADD COLUMN "punchOutSlipId" TEXT UNIQUE;
ALTER TABLE "LateAdjustment" ADD COLUMN "requestedSeconds" INTEGER, ADD COLUMN "approvedSeconds" INTEGER;

CREATE TABLE "FaceTemplate" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL REFERENCES "Company"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "employeeId" TEXT NOT NULL REFERENCES "Employee"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "templateId" TEXT NOT NULL UNIQUE,vector DOUBLE PRECISION[] NOT NULL,samples INTEGER NOT NULL DEFAULT 0,quality DOUBLE PRECISION,
  engine TEXT NOT NULL DEFAULT 'face-api',status TEXT NOT NULL DEFAULT 'ACTIVE',"consentJson" JSONB,"enrolledBy" TEXT NOT NULL,
  "enrolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"revokedAt" TIMESTAMP(3),"revokedBy" TEXT);
CREATE INDEX "FaceTemplate_company_employee_status_idx" ON "FaceTemplate"("companyId","employeeId",status);
CREATE UNIQUE INDEX face_one_active ON "FaceTemplate"("employeeId") WHERE status='ACTIVE';
ALTER TABLE "FaceTemplate" ADD CONSTRAINT face_vector_size CHECK (array_length(vector,1)=128);

CREATE TABLE "FaceAttempt" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL,"employeeId" TEXT NOT NULL,
  "templateId" TEXT REFERENCES "FaceTemplate"("templateId") ON DELETE SET NULL ON UPDATE CASCADE,
  similarity DOUBLE PRECISION NOT NULL,distance DOUBLE PRECISION NOT NULL,quality DOUBLE PRECISION NOT NULL,outcome TEXT NOT NULL,"stationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "FaceAttempt_company_employee_created_idx" ON "FaceAttempt"("companyId","employeeId","createdAt");

CREATE TABLE "WebAuthnCredential" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL,"userId" TEXT NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "credentialId" TEXT NOT NULL UNIQUE,"publicKey" BYTEA NOT NULL,counter INTEGER NOT NULL DEFAULT 0,transports JSONB,
  "deviceType" TEXT,"backedUp" BOOLEAN NOT NULL DEFAULT false,label TEXT,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"lastUsedAt" TIMESTAMP(3));
CREATE INDEX "WebAuthnCredential_userId_idx" ON "WebAuthnCredential"("userId");

CREATE TABLE "WebAuthnChallenge" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL,"userId" TEXT NOT NULL,challenge TEXT NOT NULL UNIQUE,purpose TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "WebAuthnChallenge_user_purpose_expires_idx" ON "WebAuthnChallenge"("userId",purpose,"expiresAt");

CREATE TABLE "PunchVerification" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL,"employeeId" TEXT NOT NULL,"tokenHash" TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,moment TEXT NOT NULL,"expiresAt" TIMESTAMP(3) NOT NULL,"consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX "PunchVerification_company_employee_expires_idx" ON "PunchVerification"("companyId","employeeId","expiresAt");
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_punchInSlipId_fkey" FOREIGN KEY ("punchInSlipId") REFERENCES "PunchVerification"(id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_punchOutSlipId_fkey" FOREIGN KEY ("punchOutSlipId") REFERENCES "PunchVerification"(id) ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "PunchDevice" (
  id TEXT PRIMARY KEY,"companyId" TEXT NOT NULL REFERENCES "Company"(id) ON DELETE CASCADE ON UPDATE CASCADE,label TEXT NOT NULL,code TEXT NOT NULL,
  "keyHash" TEXT NOT NULL,"locationId" TEXT REFERENCES "Location"(id) ON DELETE SET NULL ON UPDATE CASCADE,latitude DOUBLE PRECISION,longitude DOUBLE PRECISION,
  radius INTEGER NOT NULL DEFAULT 200,"requireFace" BOOLEAN NOT NULL DEFAULT true,"allowBuddy" BOOLEAN NOT NULL DEFAULT false,"isActive" BOOLEAN NOT NULL DEFAULT true,
  "lastSeenAt" TIMESTAMP(3),"createdBy" TEXT NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE("companyId",code));
