import { z } from "zod";
import { ApiError } from "./errors";
import { effectiveLateMinutes, type PayrollRules } from "./rules";

const components = z.array(
  z.object({
    code: z.string().trim().min(1),
    name: z.string().trim().min(1),
    type: z.enum(["EARNING", "DEDUCTION"]),
    calcType: z.enum(["PERCENT_OF_BASIC", "FIXED"]),
    value: z.number().nonnegative(),
  }),
);

/** Line codes payroll writes itself (benefit lines use "BEN_<plan>"). */
export const RESERVED_CODES = ["GATE", "ADVANCE", "LWF", "OT_PAY", "LOP", "LATE", "PF", "ESI", "PT", "TDS", "CANTEEN", "LEAVE_ENC"];

export function compensation(basic: number, structure: unknown) {
  const parsed = components.safeParse(structure);
  if (!(basic > 0) || !parsed.success)
    throw new ApiError(409, "Verify basic salary and salary components before payroll");
  const codes = new Set<string>();
  let gross = 0;
  for (const item of parsed.data) {
    if (RESERVED_CODES.includes(item.code.toUpperCase()) || item.code.toUpperCase().startsWith("BEN_"))
      throw new ApiError(409, `Salary structure uses reserved payroll code ${item.code}`);
    if (codes.has(item.code)) throw new ApiError(409, "Duplicate salary component");
    codes.add(item.code);
    if (item.type === "EARNING")
      gross += Math.round((item.calcType === "FIXED" ? item.value : (basic * item.value) / 100) * 100) / 100;
  }
  if (!parsed.data.some((c) => c.type === "EARNING" && c.code === "BASIC")) gross += basic;
  return { components: parsed.data, gross: Math.round(gross * 100) / 100 };
}

export function remainingLate(
  row: {
    lateMinutes: number;
    adjustedMinutes: number;
    appliedGraceMinutes: number | null;
    shiftType: { graceMinutes: number } | null;
  },
  fallback: number,
) {
  return effectiveLateMinutes(
    row.lateMinutes - row.adjustedMinutes,
    row.appliedGraceMinutes ?? row.shiftType?.graceMinutes ?? fallback,
  );
}

// Ordinary settings are not a mechanism to amend statutory schedules.
export function statutoryTerms(r: PayrollRules) {
  return [
    r.countryPreset,
    r.pfEmployeeRate,
    r.pfWageCeiling,
    r.esiEmployeeRate,
    r.esiGrossCeiling,
    r.ptAnnualSlabs.map((s) => [s.from, s.to, s.monthly]),
    r.tdsSlabs.map((s) => [s.upto, s.rate]),
    r.standardDeduction,
    r.tdsRebateLimit ?? null,
    r.tdsCessRate ?? null,
  ];
}

/**
 * Indian payroll needs PF/ESI rates and ceilings and a TDS schedule. The PT
 * slabs may be all zero: several states levy no professional tax, and PT is
 * taken from the published rule of the plant's state anyway (see
 * payroll/statutory.ts); the settings slabs are only the fallback for
 * employees whose plant has no state.
 */
export function assertStatutoryEnabled(r: PayrollRules) {
  if (
    r.countryPreset !== "IN" ||
    ![r.pfEmployeeRate, r.esiEmployeeRate, r.pfWageCeiling, r.esiGrossCeiling].every((v) => v > 0) ||
    !r.tdsSlabs.some((s) => s.rate > 0)
  ) {
    throw new ApiError(409, "Statutory configuration requires compliance review before payroll");
  }
}
