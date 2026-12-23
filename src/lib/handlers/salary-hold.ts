import { registerApprovalHandler } from "../approval-handlers";
import { applyHoldOutcome, applyReleaseOutcome } from "../salary-hold";

/**
 * Approval outcomes for salary holds and releases (see src/lib/salary-hold.ts).
 * Import this file from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/salary-hold";
 */
registerApprovalHandler("SALARY_HOLD", {
  onApproved: (tx, request) => applyHoldOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyHoldOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyHoldOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving keeps this salary out of the bank payment until it is released.`,
});

registerApprovalHandler("SALARY_RELEASE", {
  onApproved: (tx, request) => applyReleaseOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyReleaseOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyReleaseOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving lets the held salary be paid.`,
});
