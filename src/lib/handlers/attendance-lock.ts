import { registerApprovalHandler } from "../approval-handlers";
import { applyLockOutcome, applyUnlockOutcome } from "../attendance-lock";

/**
 * Approval outcomes for the monthly attendance lock (see src/lib/attendance-lock.ts).
 * Import this file from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/attendance-lock";
 */
registerApprovalHandler("ATTENDANCE_LOCK", {
  onApproved: (tx, request) => applyLockOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyLockOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyLockOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving makes the month's attendance read-only for payroll.`,
});

registerApprovalHandler("ATTENDANCE_UNLOCK", {
  onApproved: (tx, request) => applyUnlockOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyUnlockOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyUnlockOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving reopens the month for corrections; departments must sign off again.`,
});
