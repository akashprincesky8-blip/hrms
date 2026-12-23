import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { normalizeStateCode, plantIdsFor } from "@/lib/plant-scope";

/** Signed-in user holding compliance.filings.manage (company-wide grant). */
export async function filingSession() {
  const session = await requireAuth();
  await requirePermission(session, "compliance.filings.manage", "COMPANY");
  return session;
}

type Session = Awaited<ReturnType<typeof filingSession>>;

/**
 * States whose returns the session may see and generate, or null for all.
 * A plant-restricted user covers a state only when every plant of the company
 * in that state is one of their plants; company-wide returns (PF, ESI) need
 * an unrestricted user.
 */
export async function accessibleStates(session: Session): Promise<Set<string> | null> {
  const ids = await plantIdsFor(session);
  if (!ids) return null;
  const allowed = new Set(ids);
  const locations = await db.location.findMany({ where: { companyId: session.companyId }, select: { id: true, state: true } });
  const byState = new Map<string, boolean>();
  for (const loc of locations) {
    const state = loc.state ? normalizeStateCode(loc.state) : null;
    if (!state) continue;
    byState.set(state, (byState.get(state) ?? true) && allowed.has(loc.id));
  }
  return new Set([...byState].filter(([, ok]) => ok).map(([state]) => state));
}

export function canAccess(states: Set<string> | null, state: string | null) {
  return states === null || (state !== null && states.has(state));
}
/** Every column except the file itself. */
export const FILING_SELECT = {
  id: true, kind: true, period: true, state: true, locationId: true, payrollRunId: true, fileName: true, fileSha256: true,
  rowCount: true, totalsJson: true, status: true, challanRef: true, challanDate: true, amountPaid: true, notes: true,
  generatedById: true, generatedAt: true, filedById: true, filedAt: true,
} satisfies Prisma.StatutoryFilingSelect;

