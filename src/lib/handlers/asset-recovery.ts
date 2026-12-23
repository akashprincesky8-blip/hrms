import { registerApprovalHandler } from "../approval-handlers";
import { applyRecoveryOutcome, RECOVERY_MODULE } from "../assets";

/**
 * Approval outcomes for asset recoveries (see src/lib/assets.ts).
 * Import this file from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/asset-recovery";
 */
registerApprovalHandler(RECOVERY_MODULE, {
  onApproved: (tx, request) => applyRecoveryOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyRecoveryOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyRecoveryOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving lets this amount be deducted in the full and final settlement; the working (book value after depreciation x condition, capped) is on the Assets page.`,
});
