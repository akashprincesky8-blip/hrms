-- Shared attendance terminal: employee code + PIN sign-in.
-- Nullable so existing accounts keep password-only access until a PIN is issued.
ALTER TABLE "User" ADD COLUMN "pinHash" TEXT;
ALTER TABLE "User" ADD COLUMN "pinSetAt" TIMESTAMP(3);

-- "Who still has no PIN" is a frequent HR question on the terminal settings page.
CREATE INDEX "User_companyId_pinHash_idx" ON "User"("companyId", "pinHash");
