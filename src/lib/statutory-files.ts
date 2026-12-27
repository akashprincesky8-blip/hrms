/**
 * Statutory return files built from an approved payroll run: the EPFO ECR 2.0
 * text file, the ESIC monthly contribution sheet, a state professional-tax
 * return summary and a labour welfare fund summary.
 *
 * Pure functions only. Nothing here talks to a government portal: HR
 * downloads the file and uploads it themselves. Rates come from the published
 * statutory rule passed in, or from the company payroll rules when no rule is
 * published; every result says which source it used (`totals.rateSource`).
 *
 * Each builder returns `{ fileName, content, rowCount, totals, errors }`.
 * Errors marked `blocking` mean the file is wrong without a fix (for example a
 * member without a UAN); the others are warnings HR should read before upload.
 * Messages name the employee by code and name only, never by UAN, IP number
 * or PAN.
 *
 * A company with several plants may hold several PF establishment codes,
 * ESI employer codes or PT/LWF registrations (on Location). The builders take
 * any subset of payslips, so a return for one establishment is the same
 * builder run on that establishment's employees; the helpers at the end of
 * this file group employees by their plant's code and name the scope.
 *
 * See docs/STATUTORY_FILES.md for the layouts and the assumptions made.
 */
import type { PayrollRules, SalaryComponent } from "./rules";
import { pfWages } from "./rules";
import type { LwfPayload, PfPayload, PtPayload } from "./statutory-rules";
import { escapeCsvCell, CSV_BOM } from "./client";

// ---------- Inputs ----------

export interface FilingLine { code: string; amount: number }

/** What payroll stores in Payslip.componentsJson.statutory (absent on older payslips). */
export interface StoredStatutory {
  on?: string;
  state?: string | null;
  pfGrossWages?: number | null;
  pfWages?: number | null;
  epsWages?: number | null;
  edliWages?: number | null;
  pfEmployee?: number | null;
  pfEmployerShare?: number | null;
  eps?: number | null;
  esiCovered?: boolean | null;
  esiWages?: number | null;
  esiEmployee?: number | null;
  esiEmployer?: number | null;
  ptGross?: number | null;
  pt?: number | null;
  lwfWages?: number | null;
  lwfEmployee?: number | null;
  lwfEmployer?: number | null;
  rateSource?: Record<string, string> | null;
}

export interface FilingEmployee {
  employeeCode: string;
  name: string;
  uanNumber?: string | null;
  esiNumber?: string | null;
  gender?: string | null;
  dateOfBirth?: Date | null;
  dateOfJoining: Date;
  dateOfLeaving?: Date | null;
  /** Type of the separation that ended employment (DEATH, RETIREMENT, ...), when known. */
  separationType?: string | null;
  /** Current plant state, used when the payslip does not record one. */
  state?: string | null;
  /** Employee.pfApplicable: false = not a PF member (a PF deduction is then reported with a warning). */
  pfApplicable?: boolean | null;
  /** Employee.epsEligible: false = no EPS; the whole employer share goes to EPF. */
  epsEligible?: boolean | null;
  /**
   * Plant the payslip was calculated at (Payslip.locationId), else the
   * employee's current plant for payslips from before Stage 6 (see
   * `payslipPlant`); used to split returns per establishment.
   */
  plant?: ({ id: string; name: string } & PlantRegistrations) | null;
}

/** Statutory registrations held on a plant (Location). */
export interface PlantRegistrations {
  pfEstablishmentCode?: string | null;
  esiEmployerCode?: string | null;
  ptRegistrationNo?: string | null;
  lwfRegistrationNo?: string | null;
}

export interface FilingSlip {
  employee: FilingEmployee;
  grossEarnings: number;
  otPay: number;
  lopDays: number;
  /**
   * Unpaid working days while employed, as payroll counted them
   * (componentsJson.inputs.unpaidDays); absent on payslips calculated before
   * it was stored, which fall back to the LOP proration.
   */
  unpaidDays?: number | null;
  lines: FilingLine[];
  basic: number;
  components: SalaryComponent[];
  statutory?: StoredStatutory | null;
  /** Employer costs from a compensation policy (componentsJson.cost). */
  cost?: { pf?: number | null; esi?: number | null } | null;
}

export interface FilingContext {
  /** "YYYY-MM" */
  month: string;
  /** Payroll denominator the run used (PayrollRules.workingDaysPerMonth). */
  workingDaysPerMonth: number;
  /** Establishment code / registration number when the return covers one establishment only (named in the file name). */
  establishment?: string | null;
}

export interface FilingError {
  employeeCode?: string;
  name?: string;
  message: string;
  blocking: boolean;
}

export interface RateSource {
  source: "STATUTORY_RULE" | "PAYROLL_RULES";
  ruleId?: string;
  ruleVersion?: number;
  sourceRef?: string;
  label: string;
}

export interface BuiltFile<T extends Record<string, unknown> = Record<string, unknown>> {
  fileName: string;
  content: string;
  rowCount: number;
  totals: T & { rateSource: RateSource; rounding: string };
  errors: FilingError[];
}

export interface RuleRef { id: string; version: number; sourceRef: string }

// ---------- Shared helpers ----------

const round2 = (n: number) => Math.round(n * 100) / 100;
/** Whole rupees, half away from zero (EPFO ECR amounts carry no paise). */
export const rupees = (n: number) => Math.sign(n) * Math.round(Math.abs(n));
const sum = (values: number[]) => round2(values.reduce((a, b) => a + b, 0));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function lineAmount(lines: FilingLine[], code: string): number {
  return round2(lines.filter((l) => l.code === code).reduce((a, l) => a + Number(l.amount || 0), 0));
}

function who(e: FilingEmployee) {
  return { employeeCode: e.employeeCode, name: e.name };
}

function sourceOf(rule: RuleRef | null, kind: string): RateSource {
  return rule
    ? { source: "STATUTORY_RULE", ruleId: rule.id, ruleVersion: rule.version, sourceRef: rule.sourceRef, label: `Published ${kind} rule v${rule.version} (${rule.sourceRef})` }
    : { source: "PAYROLL_RULES", label: `Company payroll rules (no published ${kind} rule in force)` };
}

const DAY = 86_400_000;
function utcDay(d: Date) { return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }
export function monthBounds(month: string) {
  const [y, m] = month.split("-").map(Number);
  const first = Date.UTC(y, m - 1, 1);
  const last = Date.UTC(y, m, 0);
  return { first, last, daysInMonth: Math.round((last - first) / DAY) + 1, monthNumber: m, year: y };
}

/** Calendar days of the month the person was employed (joining to leaving, inclusive). */
export function employmentDays(e: Pick<FilingEmployee, "dateOfJoining" | "dateOfLeaving">, month: string): number {
  const { first, last } = monthBounds(month);
  const from = Math.max(first, utcDay(e.dateOfJoining));
  const to = Math.min(last, e.dateOfLeaving ? utcDay(e.dateOfLeaving) : last);
  return to < from ? 0 : Math.round((to - from) / DAY) + 1;
}

/**
 * Whole calendar days paid in the month and NCP (non-contributory) days.
 *
 * Payroll stores the unpaid working days of the employment period on the
 * payslip (`unpaidDays`): NCP days are those days, rounded to whole days and
 * capped at the days employed, and the rest of the employed calendar days are
 * paid. (Prorating LOP from the payroll denominator, e.g. 26, over a month of
 * 25 working days would overstate NCP days.)
 *
 * Older payslips without `unpaidDays`: payroll stored LOP on its working-day
 * denominator for the whole month, joiners' and leavers' missing days
 * included, so the paid share of the month is (wd - LOP) / wd. That share of
 * the calendar month, rounded to whole days and capped at the days employed,
 * is the days paid; the rest of the employed days are NCP days.
 */
export function paidCalendarDays(slip: Pick<FilingSlip, "lopDays" | "employee" | "unpaidDays">, ctx: FilingContext) {
  const { daysInMonth } = monthBounds(ctx.month);
  const employed = employmentDays(slip.employee, ctx.month);
  const unpaid = num(slip.unpaidDays);
  if (unpaid !== null) {
    const ncp = Math.min(employed, Math.max(0, Math.round(unpaid)));
    return { paid: employed - ncp, ncp, employed };
  }
  const wd = ctx.workingDaysPerMonth > 0 ? ctx.workingDaysPerMonth : daysInMonth;
  const share = Math.max(0, Math.min(1, (wd - slip.lopDays) / wd));
  const paid = Math.min(employed, Math.round(daysInMonth * share));
  return { paid, ncp: Math.max(0, employed - paid), employed };
}

/** Earned gross: gross earnings less the LOP deduction and any leave encashment. */
export function earnedGross(slip: Pick<FilingSlip, "grossEarnings" | "lines">) {
  // A fine refund (Stage 6) pays back an earlier deduction; it is not wages for the month.
  return round2(Math.max(0, slip.grossEarnings - lineAmount(slip.lines, "LOP") - lineAmount(slip.lines, "LEAVE_ENC") - lineAmount(slip.lines, "FINE_REFUND")));
}

/** Date the person completes `years` of age (UTC calendar date), or null without a birth date. */
export function birthdayAt(dateOfBirth: Date | null | undefined, years: number): number | null {
  if (!dateOfBirth) return null;
  return Date.UTC(dateOfBirth.getUTCFullYear() + years, dateOfBirth.getUTCMonth(), dateOfBirth.getUTCDate());
}

/** File-name fragment for an establishment return ("" for a whole-company or whole-state return). */
function establishmentPart(ctx: Pick<FilingContext, "establishment">) {
  return ctx.establishment ? `${ctx.establishment.replace(/[^A-Za-z0-9-]/g, "-")}_` : "";
}

const ddmmyyyy = (d: Date) => `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;

function csv(headers: string[], rows: (string | number)[][]): string {
  return [headers, ...rows].map((r) => r.map(escapeCsvCell).join(",")).join("\r\n");
}

/** Text that may go into a `#~#`-separated ECR field: no separators, no line breaks. */
function ecrText(value: string) {
  return value.replace(/#~#/g, " ").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

// ---------- PF ECR 2.0 ----------

export interface PfRates {
  employeeRate: number;
  employerRate: number;
  epsRate: number;
  edliRate: number | null;
  adminChargesRate: number | null;
  /**
   * Minimum EPF administrative charges per month for the establishment, when
   * the published PF rule payload carries one (`adminChargesMinimum`); null =
   * no minimum applied (the charge is the rate times EPF wages).
   */
  adminChargesMinimum?: number | null;
  wageCeiling: number;
  ceilingApplies: boolean;
}

/** EPS share of PF wages under para 3 of the EPS 1995 when no rule is published. */
export const DEFAULT_EPS_RATE = 8.33;

/**
 * PF rates for the month: the published PF rule, else the company payroll
 * rules. Payroll rules hold only the employee rate and ceiling, so the
 * employer total is taken equal to the employee rate and EPS at 8.33% — both
 * are reported as assumptions.
 */
export function resolvePfRates(rule: (RuleRef & { payload: PfPayload }) | null, payroll: Pick<PayrollRules, "pfEmployeeRate" | "pfWageCeiling">) {
  if (rule) {
    const p = rule.payload;
    const minimum = (p as { adminChargesMinimum?: unknown }).adminChargesMinimum;
    return {
      rates: { employeeRate: p.employeeRate, employerRate: p.employerRate, epsRate: p.epsRate, edliRate: p.edliRate, adminChargesRate: p.adminChargesRate,
        adminChargesMinimum: typeof minimum === "number" && Number.isFinite(minimum) && minimum > 0 ? minimum : null, wageCeiling: p.wageCeiling, ceilingApplies: p.ceilingApplies } satisfies PfRates,
      source: sourceOf(rule, "PF"),
      assumptions: [] as string[],
    };
  }
  return {
    rates: { employeeRate: payroll.pfEmployeeRate, employerRate: payroll.pfEmployeeRate, epsRate: DEFAULT_EPS_RATE, edliRate: null, adminChargesRate: null, wageCeiling: payroll.pfWageCeiling, ceilingApplies: true } satisfies PfRates,
    source: sourceOf(null, "PF"),
    assumptions: [
      `Employer contribution assumed equal to the employee rate (${payroll.pfEmployeeRate}%) because company payroll rules do not hold an employer rate.`,
      `EPS taken at ${DEFAULT_EPS_RATE}% of EPS wages. Publish a PF rule to use notified rates.`,
      "EDLI and administrative charges are not estimated without a published PF rule.",
    ],
  };
}

export interface EcrRow {
  employeeCode: string;
  uan: string;
  name: string;
  grossWages: number;
  epfWages: number;
  epsWages: number;
  edliWages: number;
  epfContribution: number;
  epsContribution: number;
  epfEpsDifference: number;
  ncpDays: number;
  refundOfAdvances: number;
}

export const ECR_SEPARATOR = "#~#";
const UAN_RE = /^\d{12}$/;

/**
 * EPFO ECR 2.0 upload text: one line per member, eleven `#~#`-separated
 * fields, no header, whole rupees.
 *   UAN#~#Name#~#Gross wages#~#EPF wages#~#EPS wages#~#EDLI wages#~#
 *   EPF contribution (EE share)#~#EPS contribution#~#EPF-EPS difference (ER share)#~#NCP days#~#Refund of advances
 *
 * Members are employees with a PF deduction line this month. EPF wages are
 * the wages payroll computed contributions on (capped at the ceiling when the
 * rule says so); EPS and EDLI wages are capped at the ceiling; EPS is nil for
 * a member who reached 58 before the month began or who is not EPS-eligible
 * (Employee.epsEligible false; payroll stores EPS wages 0 for them, and for
 * a higher-pension member EPS wages above the ceiling). EE share is the PF amount
 * actually deducted; EPS = EPS wages × EPS rate and the difference = EPF
 * wages × employer rate - EPS, each rounded to whole rupees as EPFO does.
 */
export function buildPfEcr(slips: FilingSlip[], ctx: FilingContext, pf: ReturnType<typeof resolvePfRates>): BuiltFile<{
  members: number; grossWages: number; epfWages: number; epsWages: number; edliWages: number;
  epfContribution: number; epsContribution: number; epfEpsDifference: number; employerContribution: number;
  ncpDays: number; edliCharges: number | null; adminCharges: number | null; assumptions: string[];
  rates: PfRates; skippedWithoutPf: number;
}> {
  const { rates } = pf;
  const errors: FilingError[] = [];
  const rows: EcrRow[] = [];
  const { first, last } = monthBounds(ctx.month);
  let skipped = 0;
  const seenUan = new Map<string, string>();
  for (const slip of slips) {
    const e = slip.employee;
    const deducted = lineAmount(slip.lines, "PF");
    if (deducted <= 0) { skipped++; continue; }
    if (e.pfApplicable === false) errors.push({ ...who(e), message: "PF was deducted on this payslip although the employee is now marked PF not applicable; the file reports what was deducted. Check the employee record.", blocking: false });
    const uan = (e.uanNumber ?? "").replace(/\s+/g, "");
    if (!uan) { errors.push({ ...who(e), message: "PF was deducted but the employee has no UAN. Generate or link the UAN, add it to the employee record and regenerate.", blocking: true }); continue; }
    if (!UAN_RE.test(uan)) { errors.push({ ...who(e), message: "UAN must be exactly 12 digits; correct it on the employee record.", blocking: true }); continue; }
    if (seenUan.has(uan)) { errors.push({ ...who(e), message: `Same UAN as employee ${seenUan.get(uan)}; each member needs their own UAN.`, blocking: true }); continue; }
    seenUan.set(uan, e.employeeCode);

    const st = slip.statutory ?? null;
    const gross = earnedGross(slip);
    const pfGross = num(st?.pfGrossWages) ?? round2(pfWages(slip.basic, slip.components) * Math.max(0, ctx.workingDaysPerMonth - slip.lopDays) / ctx.workingDaysPerMonth);
    const epf = num(st?.pfWages) ?? (rates.ceilingApplies ? Math.min(pfGross, rates.wageCeiling) : pfGross);
    let eps = num(st?.epsWages) ?? Math.min(pfGross, rates.wageCeiling);
    const edli = num(st?.edliWages) ?? Math.min(pfGross, rates.wageCeiling);
    const at58 = birthdayAt(e.dateOfBirth, 58);
    if (e.epsEligible === false) eps = 0;
    else if (at58 === null) errors.push({ ...who(e), message: "No date of birth on record: EPS was included without checking the age-58 limit.", blocking: false });
    else if (at58 <= first) eps = 0;
    else if (at58 <= last) errors.push({ ...who(e), message: "Turns 58 during this month: EPS is shown for the full month; EPFO limits EPS to the days before the 58th birthday, so check this line before upload.", blocking: false });

    const epfW = rupees(epf), epsW = rupees(Math.min(eps, epf)), edliW = rupees(edli);
    const ee = rupees(deducted);
    const expectedEe = rupees((epfW * rates.employeeRate) / 100);
    if (Math.abs(expectedEe - ee) > 1) errors.push({ ...who(e), message: `PF deducted (₹${ee}) differs from ${rates.employeeRate}% of EPF wages (₹${expectedEe}); the file reports what was deducted.`, blocking: false });
    const epsC = rupees((epsW * rates.epsRate) / 100);
    const er = rupees((epfW * rates.employerRate) / 100);
    const diff = Math.max(0, er - epsC);
    const storedEr = num(st?.pfEmployerShare) !== null && num(st?.eps) !== null ? rupees(num(st?.pfEmployerShare)! + num(st?.eps)!) : null;
    if (storedEr !== null && Math.abs(storedEr - er) > 1) errors.push({ ...who(e), message: `Employer PF stored by payroll (₹${storedEr}) differs from the file (₹${er}).`, blocking: false });
    const { ncp } = paidCalendarDays(slip, ctx);
    rows.push({
      employeeCode: e.employeeCode, uan, name: ecrText(e.name), grossWages: rupees(gross), epfWages: epfW, epsWages: epsW, edliWages: edliW,
      epfContribution: ee, epsContribution: epsC, epfEpsDifference: diff, ncpDays: ncp, refundOfAdvances: 0,
    });
  }
  const lines = rows.map((r) => [r.uan, r.name, r.grossWages, r.epfWages, r.epsWages, r.edliWages, r.epfContribution, r.epsContribution, r.epfEpsDifference, r.ncpDays, r.refundOfAdvances].join(ECR_SEPARATOR));
  const edliWagesTotal = sum(rows.map((r) => r.edliWages));
  const epfWagesTotal = sum(rows.map((r) => r.epfWages));
  return {
    fileName: `ECR_${establishmentPart(ctx)}${ctx.month}.txt`,
    content: lines.length ? `${lines.join("\r\n")}\r\n` : "",
    rowCount: rows.length,
    errors,
    totals: {
      members: rows.length,
      grossWages: sum(rows.map((r) => r.grossWages)),
      epfWages: epfWagesTotal,
      epsWages: sum(rows.map((r) => r.epsWages)),
      edliWages: edliWagesTotal,
      epfContribution: sum(rows.map((r) => r.epfContribution)),
      epsContribution: sum(rows.map((r) => r.epsContribution)),
      epfEpsDifference: sum(rows.map((r) => r.epfEpsDifference)),
      employerContribution: sum(rows.map((r) => r.epsContribution + r.epfEpsDifference)),
      ncpDays: sum(rows.map((r) => r.ncpDays)),
      edliCharges: rates.edliRate === null ? null : rupees((edliWagesTotal * rates.edliRate) / 100),
      adminCharges: rates.adminChargesRate === null ? null
        : Math.max(rows.length && rates.adminChargesMinimum ? rupees(rates.adminChargesMinimum) : 0, rupees((epfWagesTotal * rates.adminChargesRate) / 100)),
      assumptions: pf.assumptions,
      rates,
      skippedWithoutPf: skipped,
      rateSource: pf.source,
      rounding: "Wages and contributions rounded to whole rupees (half up) per member; EPS and the EPF-EPS difference computed from rounded wages.",
    },
  };
}

// ---------- ESI monthly contribution ----------

export interface EsiRates { employeeRate: number; employerRate: number | null; grossCeiling: number }

export function resolveEsiRates(rule: (RuleRef & { payload: { employeeRate: number; employerRate: number; grossCeiling: number } }) | null, payroll: Pick<PayrollRules, "esiEmployeeRate" | "esiGrossCeiling">) {
  if (rule) return { rates: { employeeRate: rule.payload.employeeRate, employerRate: rule.payload.employerRate, grossCeiling: rule.payload.grossCeiling } satisfies EsiRates, source: sourceOf(rule, "ESI") };
  return { rates: { employeeRate: payroll.esiEmployeeRate, employerRate: null, grossCeiling: payroll.esiGrossCeiling } satisfies EsiRates, source: sourceOf(null, "ESI") };
}

/**
 * ESIC reason codes for zero working days / exits, as listed on the ESIC
 * monthly contribution template. Only the codes this module can infer are
 * used (0, 2, 3, 5); the rest are listed so HR can pick one by hand.
 */
export const ESI_REASON_CODES: Record<number, string> = {
  0: "Without reason (any other case)",
  1: "On leave",
  2: "Left service",
  3: "Retired",
  4: "Out of coverage",
  5: "Expired",
  6: "Non-implemented area",
  7: "Compliance by immediate employer",
  8: "Suspension of work",
  9: "Strike / lockout",
  10: "Retrenchment",
  11: "No work",
  12: "Does not belong to this employer",
  13: "Duplicate IP",
};

/** Codes for which ESIC needs a last working day. */
const LWD_CODES = new Set([2, 3, 5, 10]);

export const ESI_HEADERS = ["IP Number", "IP Name", "No of Days for which wages paid", "Total Monthly Wages", "Reason Code for Zero working days", "Last Working Day"];
const IP_RE = /^\d{10}$/;

/** Exit reason code for someone whose employment ended on or before the month end. */
export function exitReasonCode(separationType: string | null | undefined): number {
  if (separationType === "DEATH") return 5;
  if (separationType === "RETIREMENT") return 3;
  return 2;
}

/**
 * ESIC monthly contribution sheet (CSV, columns of the ESIC upload template).
 * Rows: employees with an ESI deduction or who are ESI-covered (payroll's
 * coverage flag, else monthly gross without overtime within the ceiling).
 * Days = whole calendar days paid; wages = earned gross incl. overtime, in
 * rupees and paise. Reason code: 2/3/5 with the last working day for exits
 * in or before the month; 0 for other rows that have paid days; blank (and a
 * warning) for zero-day rows whose reason cannot be inferred.
 */
export function buildEsiReturn(slips: FilingSlip[], ctx: FilingContext, esi: ReturnType<typeof resolveEsiRates>): BuiltFile<{
  employees: number; wages: number; employeeContribution: number; employerContributionEstimate: number | null; employerContributionPayroll: number | null;
  zeroDayRows: number; rates: EsiRates;
}> {
  const errors: FilingError[] = [];
  const rows: (string | number)[][] = [];
  const { last } = monthBounds(ctx.month);
  let wages = 0, employee = 0, payrollEmployer = 0, payrollEmployerKnown = false, zero = 0, estimate = 0;
  const seen = new Map<string, string>();
  for (const slip of slips) {
    const e = slip.employee;
    const st = slip.statutory ?? null;
    const deducted = lineAmount(slip.lines, "ESI");
    const covered = deducted > 0 || (typeof st?.esiCovered === "boolean" ? st.esiCovered : slip.grossEarnings - slip.otPay - lineAmount(slip.lines, "LEAVE_ENC") - lineAmount(slip.lines, "FINE_REFUND") <= esi.rates.grossCeiling);
    if (!covered) continue;
    const ip = (e.esiNumber ?? "").replace(/\s+/g, "");
    if (!ip) { errors.push({ ...who(e), message: "ESI-covered but has no ESIC IP number. Register the employee on the ESIC portal, add the IP number and regenerate.", blocking: true }); continue; }
    if (!IP_RE.test(ip)) { errors.push({ ...who(e), message: "ESIC IP number must be exactly 10 digits; correct it on the employee record.", blocking: true }); continue; }
    if (seen.has(ip)) { errors.push({ ...who(e), message: `Same IP number as employee ${seen.get(ip)}.`, blocking: true }); continue; }
    seen.set(ip, e.employeeCode);
    const w = round2(num(st?.esiWages) ?? earnedGross(slip));
    const { paid } = paidCalendarDays(slip, ctx);
    const left = e.dateOfLeaving && utcDay(e.dateOfLeaving) <= last ? e.dateOfLeaving : null;
    let reason: number | "" = paid > 0 ? 0 : "";
    let lwd = "";
    if (left) {
      reason = exitReasonCode(e.separationType);
      if (LWD_CODES.has(reason)) lwd = ddmmyyyy(left);
      if (paid > 0) errors.push({ ...who(e), message: `Left on ${ddmmyyyy(left)} with paid days this month: reason code ${reason} (${ESI_REASON_CODES[reason]}) and the last working day are filled in. Confirm the portal accepts an exit code on a row with wages; otherwise clear them and mark the exit on the portal.`, blocking: false });
    } else if (paid === 0) {
      errors.push({ ...who(e), message: "No paid days this month and the reason is unknown: the reason code is left blank. Fill it in before upload (1 on leave, 11 no work, 8 suspension of work, 9 strike/lockout, 0 any other).", blocking: false });
    }
    if (paid === 0) zero++;
    rows.push([ip, e.name, paid, w.toFixed(2), reason, lwd]);
    wages += w;
    employee += deducted;
    if (num(slip.cost?.esi) !== null) { payrollEmployer += slip.cost!.esi!; payrollEmployerKnown = true; }
    else if (num(st?.esiEmployer) !== null) { payrollEmployer += st!.esiEmployer!; payrollEmployerKnown = true; }
    if (esi.rates.employerRate !== null) estimate += Math.ceil(round2((w * esi.rates.employerRate) / 100));
  }
  return {
    fileName: `ESI_${establishmentPart(ctx)}${ctx.month}.csv`,
    content: CSV_BOM + csv(ESI_HEADERS, rows) + "\r\n",
    rowCount: rows.length,
    errors,
    totals: {
      employees: rows.length,
      wages: round2(wages),
      employeeContribution: round2(employee),
      employerContributionEstimate: esi.rates.employerRate === null ? null : estimate,
      employerContributionPayroll: payrollEmployerKnown ? round2(payrollEmployer) : null,
      zeroDayRows: zero,
      rates: esi.rates,
      rateSource: esi.source,
      rounding: "Days in whole calendar days; wages in rupees and paise. The employer estimate rounds each employee's share up to the next rupee, as ESIC does; the portal computes the final challan.",
    },
  };
}

// ---------- Professional tax ----------

export interface PtSlab { gender: string; from: number; to: number | null; amount: number; firstIncludesZero: boolean }

/**
 * PT slabs for the month: the published PT rule of the state (month overrides
 * applied), else the company payroll rules' `ptAnnualSlabs` (monthly amounts,
 * gross strictly above `from`, as payroll applies them).
 */
export function resolvePtSlabs(rule: (RuleRef & { payload: PtPayload }) | null, payroll: Pick<PayrollRules, "ptAnnualSlabs">, month: number) {
  if (rule) {
    return {
      slabs: rule.payload.slabs.map((s) => ({ gender: s.gender, from: s.from, to: s.to, amount: s.monthOverrides.find((o) => o.month === month)?.amount ?? s.amount, firstIncludesZero: true })) as PtSlab[],
      source: sourceOf(rule, "PT"),
    };
  }
  return {
    slabs: payroll.ptAnnualSlabs.map((s) => ({ gender: "ALL", from: s.from, to: s.to, amount: s.monthly, firstIncludesZero: false })) as PtSlab[],
    source: sourceOf(null, "PT"),
  };
}

/** Index into `slabs` of the slab for a gross and gender (gender-specific slabs win), or -1. */
export function findPtSlab(slabs: PtSlab[], gross: number, gender?: string | null): number {
  const own = slabs.some((s) => s.gender === gender);
  return slabs.findIndex((s) => s.gender === (own ? gender : "ALL")
    && (s.from === 0 && s.firstIncludesZero ? gross >= 0 : gross > s.from)
    && (s.to === null || gross <= s.to));
}

const money = (n: number) => n.toFixed(2);
const genderText = (g: string) => ({ ALL: "Everyone", MALE: "Men", FEMALE: "Women", OTHER: "Other" } as Record<string, string>)[g] ?? g;

/**
 * Professional-tax return for one state: slab-wise employee count and tax,
 * then one row per employee. Gross is payroll's earned gross (or the stored
 * `ptGross`); the slab amount is compared with the PT actually deducted.
 */
export function buildPtReturn(slips: FilingSlip[], ctx: FilingContext & { state: string }, pt: ReturnType<typeof resolvePtSlabs>): BuiltFile<{
  state: string; employees: number; taxDeducted: number; taxAsPerSlab: number;
  slabs: { slab: number; appliesTo: string; from: number; to: number | null; rate: number; employees: number; taxDeducted: number; taxAsPerSlab: number }[];
}> {
  const errors: FilingError[] = [];
  const summary = pt.slabs.map((s, i) => ({ slab: i + 1, appliesTo: genderText(s.gender), from: s.from, to: s.to, rate: s.amount, employees: 0, taxDeducted: 0, taxAsPerSlab: 0 }));
  const detail: (string | number)[][] = [];
  let taxDeducted = 0;
  for (const slip of slips) {
    const e = slip.employee;
    const gross = round2(num(slip.statutory?.ptGross) ?? earnedGross(slip));
    const deducted = lineAmount(slip.lines, "PT");
    taxDeducted += deducted;
    const index = findPtSlab(pt.slabs, gross, e.gender);
    const expected = index >= 0 ? pt.slabs[index].amount : 0;
    if (index < 0) errors.push({ ...who(e), message: `Gross ₹${money(gross)} is not covered by any PT slab; check the slab table.`, blocking: false });
    else { summary[index].employees++; summary[index].taxDeducted = round2(summary[index].taxDeducted + deducted); summary[index].taxAsPerSlab = round2(summary[index].taxAsPerSlab + expected); }
    if (Math.abs(deducted - expected) >= 0.01) errors.push({ ...who(e), message: `PT deducted ₹${money(deducted)} but the slab says ₹${money(expected)}.`, blocking: false });
    detail.push([e.employeeCode, e.name, e.gender ?? "", money(gross), index >= 0 ? index + 1 : "", money(expected), money(deducted)]);
  }
  const section1 = csv(["Slab", "Applies to", "Monthly gross above", "Up to (inclusive)", "Tax per employee", "Employees", "Tax deducted", "Tax as per slab"],
    summary.map((s) => [s.slab, s.appliesTo, money(s.from), s.to === null ? "No limit" : money(s.to), money(s.rate), s.employees, money(s.taxDeducted), money(s.taxAsPerSlab)]));
  const section2 = csv(["Employee Code", "Name", "Gender", "Gross wages", "Slab", "Tax as per slab", "Tax deducted"], detail);
  return {
    fileName: `PT_${ctx.state}_${establishmentPart(ctx)}${ctx.month}.csv`,
    content: `${CSV_BOM}${escapeCsvCell(`Professional tax return ${ctx.state}${ctx.establishment ? ` registration ${ctx.establishment}` : ""} ${ctx.month}: slab summary`)}\r\n${section1}\r\n\r\n${escapeCsvCell("Employee details")}\r\n${section2}\r\n`,
    rowCount: detail.length,
    errors,
    totals: {
      state: ctx.state,
      employees: detail.length,
      taxDeducted: round2(taxDeducted),
      taxAsPerSlab: sum(summary.map((s) => s.taxAsPerSlab)),
      slabs: summary,
      rateSource: pt.source,
      rounding: "Amounts in rupees and paise as deducted on the payslip.",
    },
  };
}

// ---------- Labour welfare fund ----------

/**
 * LWF return for one state from its published LWF rule. Returns a blocking
 * error (no file) when the month is not a deduction month. Employees with no
 * wages this month, or wages above the rule's ceiling, are not liable.
 */
export function buildLwfReturn(slips: FilingSlip[], ctx: FilingContext & { state: string }, rule: RuleRef & { payload: LwfPayload }): BuiltFile<{
  state: string; employees: number; employeeContribution: number; employeeContributionAsPerRule: number; employerContribution: number; frequency: string;
}> {
  const errors: FilingError[] = [];
  const { monthNumber } = monthBounds(ctx.month);
  const p = rule.payload;
  const rows: (string | number)[][] = [];
  let deductedTotal = 0, expectedTotal = 0, employerTotal = 0;
  if (!p.deductionMonths.includes(monthNumber)) {
    errors.push({ message: `LWF is not deducted in ${ctx.month} under the published ${ctx.state} rule (deduction months: ${p.deductionMonths.slice().sort((a, b) => a - b).join(", ")}). No return is due for this month.`, blocking: true });
  } else {
    for (const slip of slips) {
      const e = slip.employee;
      const w = round2(num(slip.statutory?.lwfWages) ?? earnedGross(slip));
      const deducted = lineAmount(slip.lines, "LWF");
      const liable = w > 0 && (p.wageCeiling === null || w <= p.wageCeiling);
      if (!liable && deducted <= 0) continue;
      const expected = liable ? p.employeeAmount : 0;
      const employer = liable ? num(slip.statutory?.lwfEmployer) ?? p.employerAmount : 0;
      if (Math.abs(deducted - expected) >= 0.01) errors.push({ ...who(e), message: `LWF deducted ₹${money(deducted)} but the rule says ₹${money(expected)}.`, blocking: false });
      rows.push([e.employeeCode, e.name, money(w), money(expected), money(deducted), money(employer)]);
      deductedTotal += deducted; expectedTotal += expected; employerTotal += employer;
    }
  }
  return {
    fileName: `LWF_${ctx.state}_${establishmentPart(ctx)}${ctx.month}.csv`,
    content: CSV_BOM + csv(["Employee Code", "Name", "Gross wages", "Employee contribution as per rule", "Employee contribution deducted", "Employer contribution"], rows) + "\r\n",
    rowCount: rows.length,
    errors,
    totals: {
      state: ctx.state,
      employees: rows.length,
      employeeContribution: round2(deductedTotal),
      employeeContributionAsPerRule: round2(expectedTotal),
      employerContribution: round2(employerTotal),
      frequency: p.frequency,
      rateSource: sourceOf(rule, "LWF"),
      rounding: "Amounts in rupees and paise.",
    },
  };
}

// ---------- Payslip adapter ----------

type JsonSlip = {
  grossEarnings: unknown; otPay: unknown; lopDays: unknown; componentsJson: unknown;
};

/** Turn a stored payslip (Decimal columns, componentsJson) into builder input. */
export function toFilingSlip(slip: JsonSlip, employee: FilingEmployee): FilingSlip {
  const json = (slip.componentsJson ?? {}) as {
    lines?: { code?: unknown; amount?: unknown }[];
    inputs?: { basic?: unknown; components?: SalaryComponent[]; unpaidDays?: unknown };
    statutory?: StoredStatutory | null;
    cost?: { pf?: number | null; esi?: number | null } | null;
  };
  return {
    employee,
    grossEarnings: Number(slip.grossEarnings ?? 0),
    otPay: Number(slip.otPay ?? 0),
    lopDays: Number(slip.lopDays ?? 0),
    unpaidDays: num(json.inputs?.unpaidDays),
    lines: (json.lines ?? []).filter((l) => typeof l.code === "string").map((l) => ({ code: String(l.code), amount: Number(l.amount ?? 0) })),
    basic: Number(json.inputs?.basic ?? 0),
    components: Array.isArray(json.inputs?.components) ? json.inputs.components : [],
    statutory: json.statutory && typeof json.statutory === "object" ? json.statutory : null,
    cost: json.cost && typeof json.cost === "object" ? json.cost : null,
  };
}

/** The state payroll recorded on the payslip, when it recorded one. */
function recordedState(slip: FilingSlip): string | null {
  const s = slip.statutory?.state;
  return typeof s === "string" && s.trim() ? s.trim().toUpperCase() : null;
}

/**
 * State the payslip was computed for (payroll's record), else the current
 * state of the payslip's plant: a payslip calculated while its plant had no
 * state can still be filed once the state is set (see stateFromPlantToday,
 * which callers report as a warning).
 */
export function slipState(slip: FilingSlip): string | null {
  const s = recordedState(slip) ?? slip.employee.state ?? null;
  return s ? s.trim().toUpperCase() : null;
}

/** True when slipState comes from the plant's current state because payroll recorded none. */
export function stateFromPlantToday(slip: FilingSlip): boolean {
  return !recordedState(slip) && !!slip.employee.state?.trim();
}

// ---------- Establishments ----------

export type GeneratedFilingKind = "PF_ECR" | "ESI_RETURN" | "PT_RETURN" | "LWF_RETURN";

/** The plant registration each return is filed under. */
export const ESTABLISHMENT_FIELD = {
  PF_ECR: "pfEstablishmentCode",
  ESI_RETURN: "esiEmployerCode",
  PT_RETURN: "ptRegistrationNo",
  LWF_RETURN: "lwfRegistrationNo",
} as const satisfies Record<GeneratedFilingKind, keyof PlantRegistrations>;

export const ESTABLISHMENT_LABEL: Record<GeneratedFilingKind, string> = {
  PF_ECR: "PF establishment code",
  ESI_RETURN: "ESI employer code",
  PT_RETURN: "PT registration number",
  LWF_RETURN: "LWF registration number",
};

/** Plant columns the establishment helpers read (a Prisma `select`). */
export const PLANT_REGISTRATION_SELECT = {
  id: true, name: true, state: true, pfEstablishmentCode: true, esiEmployerCode: true, ptRegistrationNo: true, lwfRegistrationNo: true,
} as const;

/**
 * The plant a payslip is filed under: the plant stamped on the payslip when
 * payroll calculated it, so a later transfer does not move the employee to
 * another establishment's return; else (payslips calculated before Stage 6)
 * the employee's current plant.
 */
export function payslipPlant<T>(slip: { location?: T | null; employee: { location?: T | null } }): T | null {
  return slip.location ?? slip.employee.location ?? null;
}

/** Same shape the plant master accepts: letters, digits, / or -, 3 to 30 characters. */
export const ESTABLISHMENT_CODE_RE = /^[A-Z0-9/-]{3,30}$/;

export function normalizeEstablishmentCode(code: string | null | undefined): string | null {
  const value = (code ?? "").replace(/\s+/g, "").toUpperCase();
  return value || null;
}

/** The employee's establishment for this kind of return: their current plant's code, or null. */
export function establishmentOf(slip: FilingSlip, kind: GeneratedFilingKind): string | null {
  return normalizeEstablishmentCode(slip.employee.plant?.[ESTABLISHMENT_FIELD[kind]]);
}

/**
 * Key of a return's scope as stored in StatutoryFiling.state, which the
 * "one current filing" index covers: the state code (PT, LWF) or null (PF,
 * ESI) for a whole-company / whole-state return; `<state>#<code>` for one
 * establishment ("#MHBAN0012345" for PF, "MH#27123456789P" for PT).
 * Codes never contain "#" (see ESTABLISHMENT_CODE_RE).
 */
export function filingScopeKey(state: string | null, establishment: string | null): string | null {
  return establishment ? `${state ?? ""}#${establishment}` : state;
}

export function parseFilingScope(key: string | null | undefined): { state: string | null; establishment: string | null } {
  if (!key) return { state: null, establishment: null };
  const at = key.indexOf("#");
  if (at < 0) return { state: key, establishment: null };
  return { state: key.slice(0, at) || null, establishment: key.slice(at + 1) || null };
}

/**
 * Whether two current returns of one kind and period would report the same
 * employees: same state, and either one covers the whole company/state or
 * both are the same establishment. Such returns cannot both be current.
 */
export function scopesOverlap(a: string | null, b: string | null): boolean {
  const x = parseFilingScope(a);
  const y = parseFilingScope(b);
  return x.state === y.state && (!x.establishment || !y.establishment || x.establishment === y.establishment);
}

/** Whether the payslip has the deduction (or ESI coverage) that puts the employee in this return. */
export function liableForReturn(slip: FilingSlip, kind: GeneratedFilingKind): boolean {
  switch (kind) {
    case "PF_ECR": return lineAmount(slip.lines, "PF") > 0;
    case "ESI_RETURN": return lineAmount(slip.lines, "ESI") > 0 || slip.statutory?.esiCovered === true;
    case "PT_RETURN": return lineAmount(slip.lines, "PT") > 0;
    case "LWF_RETURN": return lineAmount(slip.lines, "LWF") > 0;
  }
}

const DEDUCTION_NAME: Record<GeneratedFilingKind, string> = { PF_ECR: "a PF deduction", ESI_RETURN: "ESI cover", PT_RETURN: "a PT deduction", LWF_RETURN: "an LWF deduction" };

/**
 * Warning for an establishment return: liable employees whose plant has no
 * code are in no establishment's return (the "unassigned" group, which cannot
 * be filed on its own). Null when there are none.
 */
export function unassignedWarning(unassigned: FilingSlip[], kind: GeneratedFilingKind): FilingError | null {
  const liable = unassigned.filter((s) => liableForReturn(s, kind));
  if (!liable.length) return null;
  const plants = [...new Set(liable.map((s) => s.employee.plant?.name ?? "no plant"))].sort();
  const codes = liable.slice(0, 10).map((s) => s.employee.employeeCode).join(", ");
  return {
    message: `${liable.length} employee(s) with ${DEDUCTION_NAME[kind]} are at plants with no ${ESTABLISHMENT_LABEL[kind]} (${plants.join(", ")}) and are in no establishment's return: ${codes}${liable.length > 10 ? ", ..." : ""}. Add the ${ESTABLISHMENT_LABEL[kind]} on the plant and generate its return, or use the ${kind === "PT_RETURN" || kind === "LWF_RETURN" ? "whole-state" : "whole-company"} return.`,
    blocking: false,
  };
}

/**
 * Warning for a whole-company (or whole-state) return when the liable
 * employees' plants carry more than one code: the portals take one return per
 * establishment. Null when they share one code (or none), so such companies
 * see no change.
 */
export function multipleEstablishmentsWarning(slips: FilingSlip[], kind: GeneratedFilingKind): FilingError | null {
  const codes = [...new Set(slips.filter((s) => liableForReturn(s, kind)).map((s) => establishmentOf(s, kind)).filter((c): c is string => !!c))].sort();
  if (codes.length < 2) return null;
  return {
    message: `These employees belong to ${codes.length} different ${ESTABLISHMENT_LABEL[kind]}s (${codes.join(", ")}). The portal takes one return per establishment: generate one return per code instead of this combined file.`,
    blocking: false,
  };
}

/**
 * Establishment scope keys (see filingScopeKey) a month's payroll calls for:
 * every code carried by the plant of an employee in that return (PF: a PF
 * deduction, ESI: ESI cover; PT and LWF: every employee with a plant state,
 * keyed by state and registration). Employees whose plant has no code are
 * not counted (they are in no establishment's return). Sorted.
 */
export function expectedEstablishmentKeys(slips: FilingSlip[], kind: GeneratedFilingKind): string[] {
  const byState = kind === "PT_RETURN" || kind === "LWF_RETURN";
  const keys = new Set<string>();
  for (const slip of slips) {
    if (!byState && !liableForReturn(slip, kind)) continue;
    const code = establishmentOf(slip, kind);
    if (!code) continue;
    const state = byState ? slipState(slip) : null;
    if (byState && !state) continue;
    keys.add(filingScopeKey(state, code)!);
  }
  return [...keys].sort();
}

export interface EstablishmentPlant extends PlantRegistrations {
  id: string;
  name: string;
  state: string | null;
  /** Current (not exited) employees at the plant. */
  employees: number;
}

export interface EstablishmentEntry { key: string; code: string; state: string | null; plants: string[]; employees: number }
export interface UnassignedEntry { state: string | null; plants: string[]; employees: number }

/**
 * Establishments of one kind of return from the plant master: one entry per
 * code (per state and registration for PT and LWF), plus the plants without a
 * code, grouped by state for PT/LWF. `unplaced` counts employees with no plant
 * (PF, ESI only: they are in no state return anyway). `state` must already be
 * a normalised state code.
 */
export function listEstablishments(plants: EstablishmentPlant[], kind: GeneratedFilingKind, unplaced = 0): { establishments: EstablishmentEntry[]; unassigned: UnassignedEntry[] } {
  const byState = kind === "PT_RETURN" || kind === "LWF_RETURN";
  const found = new Map<string, EstablishmentEntry>();
  const missing = new Map<string, UnassignedEntry>();
  for (const plant of plants) {
    if (byState && !plant.state) continue;
    const state = byState ? plant.state : null;
    const code = normalizeEstablishmentCode(plant[ESTABLISHMENT_FIELD[kind]]);
    if (code) {
      const key = filingScopeKey(state, code)!;
      const entry = found.get(key) ?? { key, code, state, plants: [], employees: 0 };
      entry.plants.push(plant.name);
      entry.employees += plant.employees;
      found.set(key, entry);
    } else {
      const entry = missing.get(state ?? "") ?? { state, plants: [], employees: 0 };
      entry.plants.push(plant.name);
      entry.employees += plant.employees;
      missing.set(state ?? "", entry);
    }
  }
  if (!byState && unplaced > 0) {
    const entry = missing.get("") ?? { state: null, plants: [], employees: 0 };
    entry.plants.push("No plant");
    entry.employees += unplaced;
    missing.set("", entry);
  }
  const sortPlants = <T extends { plants: string[] }>(e: T) => ({ ...e, plants: [...e.plants].sort() });
  return {
    establishments: [...found.values()].map(sortPlants).sort((a, b) => a.key.localeCompare(b.key)),
    unassigned: [...missing.values()].map(sortPlants).sort((a, b) => (a.state ?? "").localeCompare(b.state ?? "")),
  };
}
