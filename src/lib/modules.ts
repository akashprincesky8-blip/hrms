/**
 * Organization module switches.
 *
 * A module is part of a *product*, not of the software: some organizations
 * employ labour providers and some do not, some use contractor invoices and
 * some only want employee payroll. The **platform administrator** decides per
 * organization (`Company.modulesJson`); the tenant cannot switch these on
 * itself, and nothing is assumed on by default — an organization has a module
 * only if the platform administrator granted it.
 *
 * Enforced in three places so "off" means off:
 *   - `requireModule` on every API that belongs to the module (403),
 *   - the navigation hides the entry,
 *   - role checks stop a provider login being granted at a company where the
 *     module is off.
 */
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/errors";

export const MODULES = {
  contractors: "Labour providers (contractor roster & supplier invoices)",
} as const;

export type ModuleKey = keyof typeof MODULES;
export const MODULE_KEYS = Object.keys(MODULES) as ModuleKey[];

export const isModuleKey = (value: string): value is ModuleKey => (MODULE_KEYS as string[]).includes(value);

type Flags = Partial<Record<ModuleKey, boolean>>;

/** Parse the stored JSON defensively: only known keys, only `true` counts. */
export function readModules(value: Prisma.JsonValue | null | undefined): Record<ModuleKey, boolean> {
  const source = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  return Object.fromEntries(MODULE_KEYS.map((key) => [key, source[key] === true])) as Record<ModuleKey, boolean>;
}

export function mergeModules(current: Prisma.JsonValue | null | undefined, patch: Flags): Prisma.InputJsonObject {
  const next = { ...readModules(current), ...patch } as Record<ModuleKey, boolean>;
  return Object.fromEntries(MODULE_KEYS.map((key) => [key, next[key]])) as Prisma.InputJsonObject;
}

const cache = new Map<string, { flags: Record<ModuleKey, boolean>; at: number }>();
const TTL_MS = 30_000;

/** 30 s cache: the flags are read on every request but change rarely. */
export async function moduleEnabled(companyId: string, key: ModuleKey): Promise<boolean> {
  const hit = cache.get(companyId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.flags[key];
  const company = await db.company.findUnique({ where: { id: companyId }, select: { modulesJson: true } });
  const flags = readModules(company?.modulesJson);
  cache.set(companyId, { flags, at: Date.now() });
  return flags[key];
}

/** All flags for a company, for the shell (navigation) and provider portals. */
export async function companyModules(companyId: string): Promise<Record<ModuleKey, boolean>> {
  const hit = cache.get(companyId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.flags;
  const company = await db.company.findUnique({ where: { id: companyId }, select: { modulesJson: true } });
  const flags = readModules(company?.modulesJson);
  cache.set(companyId, { flags, at: Date.now() });
  return flags;
}

/** Forget the cached flag after a platform change so it takes effect at once. */
export function clearModuleCache(companyId?: string) {
  if (companyId) cache.delete(companyId);
  else cache.clear();
}

/** Throw 403 unless the platform administrator enabled `key` for this company. */
export async function requireModule(companyId: string, key: ModuleKey = "contractors") {
  if (!(await moduleEnabled(companyId, key))) {
    throw new ApiError(403, "This feature is not enabled for your organization. Ask your platform administrator.");
  }
}
