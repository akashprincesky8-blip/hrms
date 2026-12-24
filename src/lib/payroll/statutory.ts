import { Prisma, type StatutoryRule } from "@prisma/client";
import type { StatutoryInput, StatutorySource } from "../rules";
import { ApiError } from "../errors";
import { parsePayload, periodMonths, scopeLabel, selectRule, type PayloadFor, type RuleKind } from "../statutory-rules";
import type { OtRuleTerms } from "./overtime";

/**
 * Published statutory rules for one payroll run.
 *
 * The rule in force on the last day of the payroll month applies to the
 * whole month. PF and ESI are central rules; PT, LWF and minimum wages are
 * looked up for the state of the employee's plant (Location.state). A
 * published rule wins over the employee's compensation schedule and the
 * company payroll settings; without one, those apply exactly as before.
 * Overtime (OT) rules may be central or per state (a state rule beats the
 * central one); see overtime(): its rate and hour limits.
 */

type Tx = Prisma.TransactionClient;
const KINDS = ["PF", "ESI", "PT", "LWF", "MIN_WAGE", "OT"] as const satisfies readonly RuleKind[];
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

  /**
   * Published overtime rule for the plant state (state rule first, then
   * central): the statutory overtime rate (payroll pays at least that
   * multiple of the ordinary rate; a higher company multiplier still applies)
   * and the hour limits (the stricter of these and the company OT caps
   * applies). Null without a published rule: the company OT settings apply
   * exactly as before.
   */
  overtime(state: string | null): OtRuleTerms | null {
    const rule = this.rule("OT", state);
    if (!rule) return null;
    const { rateMultiplier, maxHoursPerDay, maxHoursPerWeek, maxHoursPerQuarter } = rule.payload;
    return { rateMultiplier, maxHoursPerDay, maxHoursPerWeek, maxHoursPerQuarter, source: rule.source };
  }
}

/** Every published PF/ESI/PT/LWF/minimum-wage/overtime rule in force on `on`, in one query. */
export async function loadStatutoryBook(tx: Tx, companyId: string, on: Date): Promise<StatutoryBook> {
  const rows = await tx.statutoryRule.findMany({
    where: { companyId, kind: { in: [...KINDS] }, status: "PUBLISHED", effectiveFrom: { lte: on }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: on } }] },
  });
  return new StatutoryBook(rows, on);
}

/**
 * ESI contribution periods used when no ESI rule is published (payroll then
 * runs on the settings or compensation-schedule rates): 1 April to 30
 * September and 1 October to 31 March, as in the ESI (Central) Rules 1950.
 * A published ESI rule's own contributionPeriods always win.
 */
export const DEFAULT_ESI_CONTRIBUTION_PERIODS: readonly { fromMonth: number; toMonth: number }[] = [{ fromMonth: 4, toMonth: 9 }, { fromMonth: 10, toMonth: 3 }];

/** Earlier "YYYY-MM" months of the ESI contribution period containing `month`. */
export function earlierPeriodMonths(periods: readonly { fromMonth: number; toMonth: number }[], month: string): string[] {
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
    SELECT DISTINCT p.employeeId FROM Payslip p JOIN PayrollRun r ON r.id = p.payrollRunId
    WHERE r.companyId = ${companyId} AND r.month IN (${Prisma.join(months)}) AND r.status IN ('COMPLETED', 'LOCKED')
      AND (JSON_UNQUOTE(JSON_EXTRACT(p.componentsJson, '$.statutory.esiCovered')) = 'true'
        OR EXISTS (SELECT 1 FROM JSON_TABLE(
            CASE WHEN JSON_TYPE(JSON_EXTRACT(p.componentsJson, '$.lines')) = 'ARRAY' THEN JSON_EXTRACT(p.componentsJson, '$.lines') ELSE JSON_ARRAY() END,
            '$[*]' COLUMNS (code VARCHAR(64) PATH '$.code', amount JSON PATH '$.amount')) AS line
          WHERE line.code = 'ESI' COLLATE utf8mb4_bin
            AND CASE WHEN JSON_TYPE(line.amount) IN ('INTEGER', 'UNSIGNED INTEGER', 'DECIMAL', 'DOUBLE') THEN CAST(line.amount AS DECIMAL(20, 4)) ELSE 0 END > 0))`;
  return new Set(rows.map((r) => r.employeeId));
}

export interface EmployeeStatutory {
  input: StatutoryInput;
  /** Employer-side overrides for employerCosts(). `ptFromRule`: the schedule's PT slabs are not used. */
  employer: { pf?: { employerRate: number; wageCeiling: number; ceilingApplies: boolean }; esi?: { employerRate: number; grossCeiling: number; continuing: boolean }; esiContinuing: boolean; pfMember: boolean; ptFromRule: boolean; lwfRule: boolean };
  /** Published MIN_WAGE rule of the plant's state; the check itself is src/lib/min-wage.ts. */
  minWageRule: Resolved<"MIN_WAGE"> | null;
  /** Payslip warnings (HR): PT not applied, PT from settings slabs, higher pension, age 58. */
  warnings: string[];
}

/** Statutory flags of the employee record (Employee.pfApplicable, epsEligible, higherPensionOpted, ptExempt). */
export interface EmployeeStatutoryFlags {
  pfApplicable?: boolean | null;
  epsEligible?: boolean | null;
  higherPensionOpted?: boolean | null;
  ptExempt?: boolean | null;
  dateOfBirth?: Date | null;
}

/**
 * Whether the published PF rule allows EPS on wages above the ceiling for a
 * member who opted for higher pension. Read loosely: only an explicit
 * `higherPensionAllowed: true` on the rule payload allows it.
 */
function higherPensionAllowed(payload: object): boolean {
  return (payload as { higherPensionAllowed?: unknown }).higherPensionAllowed === true;
}

const DAY = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/**
 * Statutory terms for one employee. `baseSource` labels what applies without
 * a rule: the approved compensation schedule or the company settings.
 *
 * Professional tax: the published PT rule of the plant's state. A plant state
 * without a published PT rule means no PT is deducted (with a warning:
 * publish the state's rule, an all-zero one for a state without PT). Only an
 * employee whose plant has no state keeps the settings / schedule slabs, with
 * a warning, so companies that never set plant states see no change in
 * amounts. A PT-exempt employee (Employee.ptExempt) pays none.
 *
 * PF membership: pfApplicable false = no PF at all; epsEligible false, or 58
 * reached before the month began (as in the ECR), = no EPS, the whole
 * employer share goes to EPF; higherPensionOpted = EPS on the contribution
 * wages above the ceiling, only when the published PF rule allows it
 * (payload higherPensionAllowed) and contributions are not restricted to the
 * ceiling; otherwise EPS stays on wages up to the ceiling, with a warning.
 */
export function employeeStatutory(book: StatutoryBook, input: {
  state: string | null; gender: string | null; month: number; baseSource: StatutorySource; esiContinuing: boolean;
  employee?: EmployeeStatutoryFlags; monthStart?: Date; monthEnd?: Date;
}): EmployeeStatutory {
  const state = input.state ? input.state.trim().toUpperCase() : null;
  const out: StatutoryInput = { baseSource: input.baseSource };
  const employer: EmployeeStatutory["employer"] = { ptFromRule: false, lwfRule: false, esiContinuing: input.esiContinuing, pfMember: true };
  const warnings: string[] = [];
  const pf = book.rule("PF", null);
  if (pf) {
    out.pf = { employeeRate: pf.payload.employeeRate, employerRate: pf.payload.employerRate, epsRate: pf.payload.epsRate, edliRate: pf.payload.edliRate,
      adminChargesRate: pf.payload.adminChargesRate, wageCeiling: pf.payload.wageCeiling, ceilingApplies: pf.payload.ceilingApplies, source: pf.source };
    employer.pf = { employerRate: pf.payload.employerRate, wageCeiling: pf.payload.wageCeiling, ceilingApplies: pf.payload.ceilingApplies };
  }
  const emp = input.employee;
  if (emp) {
    const member = emp.pfApplicable !== false;
    let eps: "STANDARD" | "NONE" | "HIGHER" = member ? "STANDARD" : "NONE";
    const dob = emp.dateOfBirth ?? null;
    const at58 = dob ? Date.UTC(dob.getUTCFullYear() + 58, dob.getUTCMonth(), dob.getUTCDate()) : null;
    if (member && emp.epsEligible === false) eps = "NONE";
    else if (member && at58 !== null && input.monthStart && at58 <= DAY(input.monthStart)) eps = "NONE";
    else if (member && emp.higherPensionOpted) {
      if (pf && higherPensionAllowed(pf.payload) && !pf.payload.ceilingApplies) eps = "HIGHER";
      else warnings.push(`Higher pension opted but not applied: ${pf ? (pf.payload.ceilingApplies ? `the published PF rule (${pf.source}) restricts contributions to the wage ceiling` : `the published PF rule (${pf.source}) does not allow EPS above the wage ceiling`) : "no published PF rule"}; EPS was taken on wages up to the ceiling`);
    }
    if (member && eps !== "NONE" && at58 !== null && input.monthStart && input.monthEnd && at58 > DAY(input.monthStart) && at58 <= DAY(input.monthEnd))
      warnings.push("Turns 58 during this month: EPS was taken for the full month; EPFO limits EPS to the days before the 58th birthday, so check the ECR line");
    out.pfMember = { pf: member, eps };
    employer.pfMember = member;
  }
  const esi = book.rule("ESI", null);
  if (esi) {
    out.esi = { employeeRate: esi.payload.employeeRate, employerRate: esi.payload.employerRate, grossCeiling: esi.payload.grossCeiling, continuing: input.esiContinuing, source: esi.source };
    employer.esi = { employerRate: esi.payload.employerRate, grossCeiling: esi.payload.grossCeiling, continuing: input.esiContinuing };
  } else out.esiContinuing = input.esiContinuing;
  if (emp?.ptExempt) {
    out.ptOff = { source: "exempt (employee record)" };
    employer.ptFromRule = true;
  } else if (state) {
    const pt = book.rule("PT", state);
    if (pt) {
      // Same selection as professionalTax(): the employee's gender slabs, else "ALL".
      const own = pt.payload.slabs.filter((slab) => slab.gender === input.gender);
      const slabs = own.length ? own : pt.payload.slabs.filter((slab) => slab.gender === "ALL");
      out.pt = { slabs: slabs.map((slab) => ({ from: slab.from, to: slab.to, amount: slab.monthOverrides.find((o) => o.month === input.month)?.amount ?? slab.amount })), source: pt.source };
    } else {
      out.ptOff = { source: `not applied (no published PT rule for ${state})` };
      warnings.push(`Professional tax not applied: no published PT rule for ${state}; publish the state's PT rule (an all-zero rule if the state levies no PT)`);
    }
    employer.ptFromRule = true;
  } else {
    warnings.push(`Professional tax taken from the ${input.baseSource.startsWith("policy:") ? "compensation schedule" : "company settings"} slabs: the employee's plant has no state; set the plant's state so its published PT rule applies`);
  }
  if (state) {
    const lwf = book.rule("LWF", state);
    if (lwf) {
      out.lwf = { employeeAmount: lwf.payload.employeeAmount, employerAmount: lwf.payload.employerAmount, wageCeiling: lwf.payload.wageCeiling, due: lwf.payload.deductionMonths.includes(input.month), source: lwf.source };
      employer.lwfRule = true;
    }
  }
  return { input: out, employer, minWageRule: state ? book.rule("MIN_WAGE", state) : null, warnings };
}
