import { registerApprovalHandler, type ApprovalHandler } from "../approval-handlers";
import { applyApprovedAction, approverNoticeOf, caseLink, DISCIPLINARY_MODULE, revertProposal } from "../disciplinary";

/**
 * DISCIPLINARY_ACTION approvals (see src/lib/disciplinary.ts):
 *   approved  -> case DECIDED, action set, decision letter issued
 *                (WARNING / SUSPENSION / TERMINATION / OTHER for demotion;
 *                none for NONE or VERBAL_WARNING), employee notified, appeal
 *                window opened. TERMINATION does not exit the employee: HR
 *                starts a Separation of type TERMINATION.
 *   rejected / cancelled -> the case returns to ENQUIRY, SHOW_CAUSE or OPEN
 *                and the proposed action is cleared.
 * A proposed fine above the pay policy's cap carries a note for the
 * approvers (approverNoticeOf), shown first in the inbox description.
 */
export const disciplinaryApprovalHandler: ApprovalHandler = {
  onApproved: (tx, request) => applyApprovedAction(tx, request),
  onRejected: (tx, request) => revertProposal(tx, request, "REJECTED"),
  onCancelled: (tx, request) => revertProposal(tx, request, "CANCELLED"),
  describe: (request) => {
    const notice = approverNoticeOf(request);
    return `Disciplinary action.${notice ? ` ${notice}` : ""} Review the show-cause notice, the reply and the enquiry record at ${caseLink(request.entityId)} before deciding.`;
  },
};

registerApprovalHandler(DISCIPLINARY_MODULE, disciplinaryApprovalHandler);
