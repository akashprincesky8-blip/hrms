import { registerApprovalHandler } from "../approval-handlers";
import { applyVehicleDecision } from "../gate";

/**
 * Approval outcomes for vehicle passes (see src/lib/gate.ts). Import this file
 * from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/vehicle-pass";
 */
registerApprovalHandler("VEHICLE_PASS", {
  onApproved: (tx, request) => applyVehicleDecision(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyVehicleDecision(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyVehicleDecision(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving lets the security desk let the vehicle in from 6 hours before to 24 hours after the expected time.`,
});
