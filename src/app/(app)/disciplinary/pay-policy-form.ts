/** Pure parsing of the disciplinary pay-policy editor (see pay-policy.tsx). Mirrors disciplinePolicySchema in src/lib/discipline-pay.ts. */

export interface DisciplinePolicy {
  fineCapPercent: number;
  /**
   * Recovery period in payroll months. Omitted (blank in the form) = the
   * server default of 3 months (DEFAULT_FINE_MAX_MONTHS); null = no limit.
   */
  fineMaxMonths?: number | null;
  suspensionSubsistence: { firstDays: number; firstPercent: number; laterPercent: number };
  suspensionCountsAsLop: boolean;
}

/** Whole number or decimal in [min, max]; blank only when `optional`. */
function parseNumber(raw: string | undefined, label: string, min: number, max: number, opts: { integer?: boolean; optional?: boolean } = {}): number | undefined {
  const text = (raw ?? "").trim();
  if (!text) {
    if (opts.optional) return undefined;
    throw new Error(`${label} is required`);
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max || (opts.integer && !Number.isInteger(value))) {
    throw new Error(`${label} must be ${opts.integer ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
  return value;
}

/** Recovery-period choice in the editor: a number of months (blank = default 3) or no limit at all. */
export const FINE_LIMIT_MONTHS = "months";
export const FINE_LIMIT_NONE = "none";

/** How a stored fineMaxMonths reads in the editor and the summary. */
export function fineLimitText(months: number | null | undefined): string {
  return months == null ? "no limit" : `${months} payroll month${months === 1 ? "" : "s"}`;
}

/**
 * Validated policy from the editor's form values (throws with a readable
 * message). `fineLimit` "none" sends fineMaxMonths: null (no recovery
 * limit); otherwise a filled `fineMaxMonths` is sent and a blank one is left
 * out, which the server reads as the default of 3 months.
 */
export function policyFromForm(v: Record<string, string>): DisciplinePolicy {
  const noLimit = v.fineLimit === FINE_LIMIT_NONE;
  const fineMaxMonths = noLimit ? null : parseNumber(v.fineMaxMonths, "Recovery period (months)", 1, 120, { integer: true, optional: true });
  return {
    fineCapPercent: parseNumber(v.fineCapPercent, "Fine cap", 0, 100)!,
    ...(fineMaxMonths !== undefined ? { fineMaxMonths } : {}),
    suspensionSubsistence: {
      firstDays: parseNumber(v.firstDays, "First period (days)", 0, 3650, { integer: true })!,
      firstPercent: parseNumber(v.firstPercent, "Subsistence in the first period", 0, 100)!,
      laterPercent: parseNumber(v.laterPercent, "Subsistence after the first period", 0, 100)!,
    },
    suspensionCountsAsLop: v.suspensionCountsAsLop !== "no",
  };
}
