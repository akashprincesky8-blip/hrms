import type { ApprovalRequest, Prisma } from "@prisma/client";

/**
 * What a business module does when one of its approval requests finishes.
 * Handlers run inside the decision's transaction: throwing rolls back the
 * decision too, so the record and its approval can never disagree.
 *
 * A module registers once, at import time, from its own server file:
 *
 *   registerApprovalHandler("OFFER", { onApproved: async (tx, request) => { ... } });
 *
 * The decision API (src/app/api/approvals/[id]/route.ts) only sees handlers
 * whose registering file is part of its import graph, so each module's
 * registration file must also be imported there. A request whose module has
 * no handler cannot be finally approved or rejected (fail closed: a decision
 * that silently skips its side effect is worse than a refused one).
 */
export interface ApprovalHandler {
  onApproved(tx: Prisma.TransactionClient, request: ApprovalRequest): Promise<void> | void;
  onRejected?(tx: Prisma.TransactionClient, request: ApprovalRequest): Promise<void> | void;
  onCancelled?(tx: Prisma.TransactionClient, request: ApprovalRequest): Promise<void> | void;
  /** One-line summary for the inbox; never include salary amounts (managers see it). */
  describe?(request: ApprovalRequest): string;
  /**
   * User ids of other parties to the record (besides the requester and the
   * subject) who must never decide its approval, e.g. the colleague in a
   * shift swap. Called by startApproval inside the submitting transaction;
   * they are removed from every step like the requester.
   */
  partiesOf?(tx: Prisma.TransactionClient, record: { companyId: string; entityType: string; entityId: string }): Promise<string[]> | string[];
}

// Shared through globalThis so a module evaluated twice (dev HMR, separate
// route bundles in one process) still sees one registry.
const store = globalThis as unknown as { __hrmsApprovalHandlers?: Map<string, ApprovalHandler> };
const registry = (store.__hrmsApprovalHandlers ??= new Map<string, ApprovalHandler>());

/** Register (or replace, for hot reload) the handler for a module. */
export function registerApprovalHandler(module: string, handler: ApprovalHandler): void {
  if (!module.trim()) throw new Error("Approval module name is required");
  if (typeof handler?.onApproved !== "function") throw new Error(`Approval handler for ${module} needs onApproved`);
  registry.set(module, handler);
}

export function getApprovalHandler(module: string): ApprovalHandler | undefined {
  return registry.get(module);
}

/** Test helper: forget a registration. */
export function unregisterApprovalHandler(module: string): void {
  registry.delete(module);
}
