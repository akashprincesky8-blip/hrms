-- Separate platform identities cannot authenticate as tenant users.
CREATE TABLE "PlatformAdmin" (
  id text PRIMARY KEY, slot integer NOT NULL UNIQUE CHECK (slot BETWEEN 1 AND 3),
  name text NOT NULL, email text NOT NULL UNIQUE, "passwordHash" text NOT NULL,
  "isActive" boolean NOT NULL DEFAULT true, "tokenVersion" integer NOT NULL DEFAULT 0,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL
);
CREATE TABLE "PlatformPlan" (
  id text PRIMARY KEY, name text NOT NULL UNIQUE, "monthlyPrice" decimal(12,2) NOT NULL DEFAULT 0,
  "annualPrice" decimal(12,2) NOT NULL DEFAULT 0, description text, "isActive" boolean NOT NULL DEFAULT true,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "platform_plan_nonnegative" CHECK ("monthlyPrice" >= 0 AND "annualPrice" >= 0)
);
ALTER TABLE "Company" ADD COLUMN "isSuspended" boolean NOT NULL DEFAULT false,
  ADD COLUMN "createdByPlatformAdminId" text REFERENCES "PlatformAdmin"(id) ON DELETE SET NULL,
  ADD COLUMN "platformPlanId" text REFERENCES "PlatformPlan"(id) ON DELETE SET NULL,
  ADD COLUMN "trialEndsAt" date, ADD COLUMN "paidUntil" date,
  ADD COLUMN "billingCycle" text NOT NULL DEFAULT 'MONTHLY' CHECK ("billingCycle" IN ('MONTHLY', 'ANNUAL'));
CREATE TABLE "PlatformAuditLog" (
  id text PRIMARY KEY, "adminId" text NOT NULL REFERENCES "PlatformAdmin"(id) ON DELETE RESTRICT,
  action text NOT NULL, "companyId" text, details jsonb, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PlatformAuditLog_companyId_createdAt_idx" ON "PlatformAuditLog" ("companyId", "createdAt");
CREATE INDEX "PlatformAuditLog_adminId_createdAt_idx" ON "PlatformAuditLog" ("adminId", "createdAt");
