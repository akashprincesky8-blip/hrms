-- Indexes for the hot list queries added/fixed in the hardening pass:
-- audit trail (company + newest first), notifications (user unread inbox),
-- and an employee's regularization history (newest first).
-- Additive only; safe on existing data.

CREATE INDEX "AuditLog_companyId_createdAt_idx"
  ON "AuditLog" ("companyId", "createdAt");

CREATE INDEX "Notification_userId_isRead_createdAt_idx"
  ON "Notification" ("userId", "isRead", "createdAt");

CREATE INDEX "RegularizationRequest_employeeId_createdAt_idx"
  ON "RegularizationRequest" ("employeeId", "createdAt");
