import { registerApprovalHandler } from "../approval-handlers";
import { applyVisitorDecision } from "../gate";

/**
 * Approval outcomes for visitor passes (see src/lib/gate.ts). Import this file
 * from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/visitor-pass";
 */
registerApprovalHandler("VISITOR_PASS", {
  onApproved: (tx, request) => applyVisitorDecision(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyVisitorDecision(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyVisitorDecision(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving lets the security desk check this visitor in during the pass window, after the safety briefing.`,
});
