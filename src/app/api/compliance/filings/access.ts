import type { FilingKind, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { normalizeStateCode, plantIdsFor } from "@/lib/plant-scope";
import {
  ESTABLISHMENT_FIELD, PLANT_REGISTRATION_SELECT, filingScopeKey, normalizeEstablishmentCode, parseFilingScope, type GeneratedFilingKind,
} from "@/lib/statutory-files";

/** Signed-in user holding compliance.filings.manage (company-wide grant). */
export async function filingSession() {
  const session = await requireAuth();
  await requirePermission(session, "compliance.filings.manage", "COMPANY");
  return session;
}

type Session = Awaited<ReturnType<typeof filingSession>>;

export const GENERATED_KINDS = ["PF_ECR", "ESI_RETURN", "PT_RETURN", "LWF_RETURN"] as const satisfies readonly GeneratedFilingKind[];
export const STATE_KINDS = new Set<GeneratedFilingKind>(["PT_RETURN", "LWF_RETURN"]);

/** Plant columns the establishment logic reads. */
export const PLANT_SELECT = PLANT_REGISTRATION_SELECT satisfies Prisma.LocationSelect;
export type PlantRow = Prisma.LocationGetPayload<{ select: typeof PLANT_SELECT }>;

/** Scope key of a plant for one kind of return (see filingScopeKey), or null when the plant has no code. */
export function plantScopeKey(plant: PlantRow, kind: GeneratedFilingKind): string | null {
  const code = normalizeEstablishmentCode(plant[ESTABLISHMENT_FIELD[kind]]);
  if (!code) return null;
  if (STATE_KINDS.has(kind)) {
    const state = plant.state ? normalizeStateCode(plant.state) : null;
    return state ? filingScopeKey(state, code) : null;
  }
  return filingScopeKey(null, code);
}

/** What a plant-restricted user may see and generate; null = everything. */
export interface FilingScopes {
  /** States whose whole-state returns they cover. */
  states: Set<string>;
  /** Establishment scope keys they cover, per kind of return. */
  keys: Record<GeneratedFilingKind, Set<string>>;
  /** Their plant ids. */
  plantIds: Set<string>;
}

/**
 * Returns a plant-restricted user may work with, or null for all. A user
 * covers a state, or an establishment (one PF/ESI code, one PT/LWF
 * registration in a state), only when every plant of the company in it is one
 * of their plants. Whole-company PF and ESI returns need an unrestricted user.
 */
export async function accessibleScopes(session: Session): Promise<FilingScopes | null> {
  const ids = await plantIdsFor(session);
  if (!ids) return null;
  const allowed = new Set(ids);
  const plants = await db.location.findMany({ where: { companyId: session.companyId }, select: PLANT_SELECT });
  const covered = (keyOf: (plant: PlantRow) => string | null) => {
    const ok = new Map<string, boolean>();
    for (const plant of plants) {
      const key = keyOf(plant);
      if (key) ok.set(key, (ok.get(key) ?? true) && allowed.has(plant.id));
    }
    return new Set([...ok].filter(([, yes]) => yes).map(([key]) => key));
  };
  return {
    states: covered((plant) => (plant.state ? normalizeStateCode(plant.state) : null)),
    keys: Object.fromEntries(GENERATED_KINDS.map((kind) => [kind, covered((plant) => plantScopeKey(plant, kind))])) as FilingScopes["keys"],
    plantIds: allowed,
  };
}

/** States whose returns the session may see and generate, or null for all. */
export async function accessibleStates(session: Session): Promise<Set<string> | null> {
  return (await accessibleScopes(session))?.states ?? null;
}

export function canAccess(states: Set<string> | null, state: string | null) {
  return states === null || (state !== null && states.has(state));
}

/** Whether the session may see a filing of this kind and stored scope key (StatutoryFiling.state). */
export function canAccessFiling(scopes: FilingScopes | null, kind: FilingKind, key: string | null) {
  if (scopes === null) return true;
  if (key === null) return false;
  if (!parseFilingScope(key).establishment) return scopes.states.has(key);
  return (scopes.keys as Partial<Record<FilingKind, Set<string>>>)[kind]?.has(key) ?? false;
}

/** Prisma filter for the filings a restricted user may list. */
export function filingWhere(scopes: FilingScopes | null): Prisma.StatutoryFilingWhereInput {
  if (!scopes) return {};
  return {
    OR: [
      { state: { in: [...scopes.states] } },
      ...GENERATED_KINDS.map((kind) => ({ kind, state: { in: [...scopes.keys[kind]] } })),
    ],
  };
}

/** A filing with its scope key split into the state and the establishment code. */
export function withScope<T extends { state: string | null }>(filing: T) {
  const { state, establishment } = parseFilingScope(filing.state);
  return { ...filing, stateCode: state, establishment };
}

/** Every column except the file itself. */
export const FILING_SELECT = {
  id: true, kind: true, period: true, state: true, locationId: true, payrollRunId: true, fileName: true, fileSha256: true,
  rowCount: true, totalsJson: true, status: true, challanRef: true, challanDate: true, amountPaid: true, notes: true,
  generatedById: true, generatedAt: true, filedById: true, filedAt: true,
} satisfies Prisma.StatutoryFilingSelect;
