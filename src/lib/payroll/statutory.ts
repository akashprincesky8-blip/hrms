import type { Prisma, StatutoryRule } from "@prisma/client";
import type { StatutoryInput, StatutorySource } from "../rules";
import { ApiError } from "../errors";
import { parsePayload, periodMonths, scopeLabel, selectRule, type PayloadFor, type RuleKind } from "../statutory-rules";

/**
 * Published statutory rules for one payroll run.
 *
 * The rule in force on the last day of the payroll month applies to the
 * whole month. PF and ESI are central rules; PT, LWF and minimum wages are
 * looked up for the state of the employee's plant (Location.state). A
 * published rule wins over the employee's compensation schedule and the
 * company payroll settings; without one, those apply exactly as before.
 */

type Tx = Prisma.TransactionClient;
const KINDS = ["PF", "ESI", "PT", "LWF", "MIN_WAGE"] as const satisfies readonly RuleKind[];
type Kind = (typeof KINDS)[number];

export interface Resolved<K extends Kind> { id: string; version: number; source: StatutorySource; payload: PayloadFor<K> }

export const ruleSource = (rule: Pick<StatutoryRule, "id" | "version">): StatutorySource => `rule:${rule.id} v${rule.version}`;

export class StatutoryBook {
  private cache = new Map<string, Resolved<Kind> | null>();
  constructor(private rows: StatutoryRule[], readonly on: Date) {}

  get empty() { return this.rows.length === 0; }

  rule<K extends Kind>(kind: K, state: string | null): Resolved<K> | null {
    const key = `${kind}|${state ?? ""}`;
    if (this.cache.has(key)) return this.cache.get(key) as Resolved<K> | null;
    const row = selectRule(this.rows, { kind, state, on: this.on });
    let resolved: Resolved<K> | null = null;
    if (row) {
      const payload = parsePayload(kind, row.payloadJson);
      if (!payload.success) throw new ApiError(409, `Published ${scopeLabel(row.kind, row.state)} rule version ${row.version} has invalid values (${payload.message}); publish a corrected version`);
      resolved = { id: row.id, version: row.version, source: ruleSource(row), payload: payload.data as PayloadFor<K> };
    }
    this.cache.set(key, resolved);
    return resolved;
  }
}

/** Every published PF/ESI/PT/LWF/minimum-wage rule in force on `on`, in one query. */
export async function loadStatutoryBook(tx: Tx, companyId: string, on: Date): Promise<StatutoryBook> {
  const rows = await tx.statutoryRule.findMany({
    where: { companyId, kind: { in: [...KINDS] }, status: "PUBLISHED", effectiveFrom: { lte: on }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: on } }] },
  });
  return new StatutoryBook(rows, on);
}

/** Earlier "YYYY-MM" months of the ESI contribution period containing `month`. */
export function earlierPeriodMonths(periods: { fromMonth: number; toMonth: number }[], month: string): string[] {
  const [year, m] = month.split("-").map(Number);
  const period = periods.find((p) => periodMonths(p).includes(m));
  if (!period) return [];
  const months = periodMonths(period);
  const out: string[] = [];
  for (let i = 0; i < months.indexOf(m); i++) {
    const value = months[i];
    // A period wrapping the year end (Oct–Mar) starts in the previous year.
    const y = value > m ? year - 1 : year;
    out.push(`${y}-${String(value).padStart(2, "0")}`);
  }
  return out;
}

/**
 * Employees covered by ESI in an earlier month of the current contribution
 * period (an ESI deduction, or esiCovered on a payslip of a calculated or
 * approved run). They stay covered until the period ends.
 */
export async function esiCoveredEarlier(tx: Tx, companyId: string, months: string[]): Promise<Set<string>> {
  if (!months.length) return new Set();
  const rows = await tx.$queryRaw<{ employeeId: string }[]>`
    SELECT DISTINCT p."employeeId" FROM "Payslip" p JOIN "PayrollRun" r ON r.id = p."payrollRunId"
    WHERE r."companyId" = ${companyId} AND r.month = ANY(${months}::text[]) AND r.status IN ('COMPLETED', 'LOCKED')
      AND (p."componentsJson" -> 'statutory' ->> 'esiCovered' = 'true'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p."componentsJson" -> 'lines') = 'array' THEN p."componentsJson" -> 'lines' ELSE '[]'::jsonb END) AS line
          WHERE line ->> 'code' = 'ESI' AND CASE WHEN jsonb_typeof(line -> 'amount') = 'number' THEN (line ->> 'amount')::numeric ELSE 0 END > 0))`;
  return new Set(rows.map((r) => r.employeeId));
}

export interface EmployeeStatutory {
  input: StatutoryInput;
  /** Employer-side overrides for employerCosts(). */
  employer: { pf?: { employerRate: number; wageCeiling: number; ceilingApplies: boolean }; esi?: { employerRate: number; grossCeiling: number; continuing: boolean }; ptFromRule: boolean; lwfRule: boolean };
  minWage: { checked: false; source: StatutorySource; reason: string } | null;
}

/**
 * Statutory terms for one employee. `baseSource` labels what applies without
 * a rule: the approved compensation schedule or the company settings.
 */
export function employeeStatutory(book: StatutoryBook, input: { state: string | null; gender: string | null; month: number; baseSource: StatutorySource; esiContinuing: boolean }): EmployeeStatutory {
  const state = input.state ? input.state.trim().toUpperCase() : null;
  const out: StatutoryInput = { baseSource: input.baseSource };
  const employer: EmployeeStatutory["employer"] = { ptFromRule: false, lwfRule: false };
  const pf = book.rule("PF", null);
  if (pf) {
    out.pf = { ...pf.payload, source: pf.source };
    employer.pf = { employerRate: pf.payload.employerRate, wageCeiling: pf.payload.wageCeiling, ceilingApplies: pf.payload.ceilingApplies };
  }
  const esi = book.rule("ESI", null);
  if (esi) {
    out.esi = { employeeRate: esi.payload.employeeRate, employerRate: esi.payload.employerRate, grossCeiling: esi.payload.grossCeiling, continuing: input.esiContinuing, source: esi.source };
    employer.esi = { employerRate: esi.payload.employerRate, grossCeiling: esi.payload.grossCeiling, continuing: input.esiContinuing };
  }
  if (state) {
    const pt = book.rule("PT", state);
    if (pt) {
      // Same selection as professionalTax(): the employee's gender slabs, else "ALL".
      const own = pt.payload.slabs.filter((slab) => slab.gender === input.gender);
      const slabs = own.length ? own : pt.payload.slabs.filter((slab) => slab.gender === "ALL");
      out.pt = { slabs: slabs.map((slab) => ({ from: slab.from, to: slab.to, amount: slab.monthOverrides.find((o) => o.month === input.month)?.amount ?? slab.amount })), source: pt.source };
      employer.ptFromRule = true;
    }
    const lwf = book.rule("LWF", state);
    if (lwf) {
      out.lwf = { employeeAmount: lwf.payload.employeeAmount, employerAmount: lwf.payload.employerAmount, wageCeiling: lwf.payload.wageCeiling, due: lwf.payload.deductionMonths.includes(input.month), source: lwf.source };
      employer.lwfRule = true;
    }
  }
  const minWage = state ? book.rule("MIN_WAGE", state) : null;
  return {
    input: out, employer,
    // Employees carry no industry, zone or skill category, so the notified
    // row cannot be chosen; the check is recorded as not done, never guessed.
    minWage: minWage ? { checked: false, source: minWage.source, reason: "Employee has no industry, zone or skill category to match a minimum-wage row" } : null,
  };
}
