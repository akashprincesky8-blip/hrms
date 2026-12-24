/**
 * Pure parsing and formatting of a stored payslip (Payslip.componentsJson)
 * for display: earnings and deduction lines, employer contributions, CTC,
 * statutory details and warnings, plus run-level summaries.
 *
 * It reads every calculation version and never assumes a key exists:
 *  - v1: `{ lines }` only (or `{}` / null).
 *  - v2: adds `cost` (compensation policy: pf, esi, fixed, employerCost,
 *        monthly, annual) and `policyId`.
 *  - v3: adds `statutory` (wages, employee and employer shares, rateSource,
 *        state, on), `employerBenefits`, `warnings` and `inputs`.
 * Unknown line codes, line types, statutory keys and warning kinds are shown
 * with a readable fallback label instead of being dropped.
 *
 * ## Warning visibility
 * Warnings are internal to payroll (HR/ADMIN) by default. An employee sees a
 * warning only when it is about their own pay in a way they can act on or
 * should expect, i.e. its audience is EMPLOYEE:
 *  - explicitly, when the engine stores `{ code, message, audience: "EMPLOYEE" | "ALL" }`;
 *  - or by kind, for the codes in WARNING_KINDS whose audience is EMPLOYEE
 *    (a deduction that was not taken or was postponed: benefit premium,
 *    canteen, advance recovery).
 * Statutory and configuration warnings (rule missing, minimum wage not
 * checked or short, PT/LWF not applied, tax rule missing) and any unknown
 * kind stay HR-only. `audience: "HR"` always hides a warning from employees.
 */

export type Audience = "HR" | "EMPLOYEE";
export type Viewer = "HR" | "EMPLOYEE";

export interface SlipLine { code: string; label: string; type: string; amount: number }
export interface Amount { code: string; label: string; amount: number }
export interface Detail { code: string; label: string; value: string }
export interface SlipWarning { code: string; label: string; message: string; audience: Audience }

export interface PayslipView {
  /** Inferred from the keys present (1 = lines only, 2 = policy cost, 3 = statutory). */
  version: 1 | 2 | 3;
  earnings: SlipLine[];
  deductions: SlipLine[];
  /** Lines of any other type (informational; not part of gross or deductions). */
  otherLines: SlipLine[];
  gross: number;
  /** Loss-of-pay deduction, excluded from cost to company. */
  lop: number;
  employer: Amount[];
  employerTotal: number;
  /** False on slips that record no employer data (v1): CTC is then unknown. */
  employerRecorded: boolean;
  /** Gross earnings after LOP plus employer contributions; null if not recorded. */
  ctc: number | null;
  /** Policy CTC at full attendance (v2+ cost.monthly / cost.annual), when present. */
  scheduleCtc: { monthly: number; annual: number } | null;
  /** Statutory wages and coverage, visible to the employee too. */
  statutory: Detail[];
  /** Rate sources and other internal statutory keys: HR only. */
  statutoryInternal: Detail[];
  /** Other recorded keys (minimum-wage check, suspension, fine recoveries, unknown keys): HR only. */
  extras: Detail[];
  /** Already filtered for the viewer. */
  warnings: SlipWarning[];
}

// ---------- Labels ----------

/** Fallback labels for line codes when the stored line has no name. */
export const LINE_LABELS: Record<string, string> = {
  BASIC: "Basic salary", DA: "Dearness allowance", HRA: "House rent allowance", OT_PAY: "Overtime pay",
  LEAVE_ENC: "Leave encashment", SUBSISTENCE: "Subsistence allowance (suspension)",
  MIN_WAGE_TOPUP: "Minimum wage top-up", ARREARS: "Arrears",
  PF: "Provident Fund (employee)", ESI: "ESI (employee)", PT: "Professional tax", LWF: "Labour welfare fund (employee)",
  TDS: "Income tax (TDS)", LATE: "Late arrival deduction", LOP: "Loss of pay", ADVANCE: "Salary advance recovery",
  CANTEEN: "Canteen", CANTEEN_ARREARS: "Canteen arrears", GATE: "Unpaid gate pass", FINE: "Disciplinary fine",
};

/** Labels for employer-side keys (componentsJson.statutory / cost). */
export const EMPLOYER_LABELS: Record<string, string> = {
  pfEmployerShare: "Employer PF (EPF)", eps: "Pension fund (EPS)", edli: "EDLI insurance", adminCharges: "PF admin charges",
  esiEmployer: "Employer ESI", lwfEmployer: "Employer labour welfare fund",
  "cost.pf": "Employer PF", "cost.esi": "Employer ESI", "cost.fixed": "Benefits and provisions",
};

/** Labels for statutory detail keys. */
export const STATUTORY_LABELS: Record<string, string> = {
  state: "State", on: "Rates as on", esiCovered: "ESI covered",
  pfGrossWages: "PF gross wages", pfWages: "PF wages", epsWages: "EPS wages", edliWages: "EDLI wages",
  esiWages: "ESI wages", ptGross: "PT wages", lwfWages: "LWF wages",
  "rateSource.pf": "PF rates", "rateSource.esi": "ESI rates", "rateSource.pt": "PT rates", "rateSource.lwf": "LWF rates",
  "rateSource.tds": "TDS basis", "rateSource.minWage": "Minimum wage",
  minWage: "Minimum wage check",
};

/** Labels for other top-level componentsJson keys shown to HR. */
export const EXTRA_LABELS: Record<string, string> = {
  minWage: "Minimum wage check", suspension: "Suspension", fineRecoveries: "Fine recoveries",
};

/** Top-level keys rendered elsewhere or internal to the calculation. */
const ROOT_KEYS = new Set([
  "lines", "grossEarnings", "totalDeductions", "netPay", "otPay", "lopDays", "workedDays", "paidDays",
  "statutory", "cost", "policyId", "employerBenefits", "employerContributions", "warnings", "inputs",
]);

/** Employee amounts already shown as deduction lines: not repeated as details. */
const STATUTORY_LINE_KEYS = new Set(["pfEmployee", "esiEmployee", "pt", "lwfEmployee", "tds"]);
const STATUTORY_PUBLIC_KEYS = new Set(["state", "on", "esiCovered", "pfGrossWages", "pfWages", "epsWages", "edliWages", "esiWages", "ptGross", "lwfWages"]);

/** Known warning kinds: label and who may see them. */
export const WARNING_KINDS: Record<string, { label: string; audience: Audience }> = {
  MIN_WAGE_NOT_CHECKED: { label: "Minimum wage not checked", audience: "HR" },
  MIN_WAGE_SHORTFALL: { label: "Below minimum wage", audience: "HR" },
  TAX_RULE_MISSING: { label: "Income tax rule missing", audience: "HR" },
  STATUTORY_RULE_MISSING: { label: "Statutory rule missing", audience: "HR" },
  PT_NOT_APPLIED: { label: "Professional tax not applied", audience: "HR" },
  LWF_NOT_APPLIED: { label: "LWF not applied", audience: "HR" },
  FINE_NOT_RECOVERED: { label: "Fine not recovered", audience: "HR" },
  SUBSISTENCE: { label: "Subsistence allowance", audience: "HR" },
  ARREARS: { label: "Arrears", audience: "HR" },
  BENEFIT_NOT_DEDUCTED: { label: "Benefit premium not deducted", audience: "EMPLOYEE" },
  CANTEEN_NOT_DEDUCTED: { label: "Canteen not deducted", audience: "EMPLOYEE" },
  ADVANCE_DEFERRED: { label: "Advance recovery postponed", audience: "EMPLOYEE" },
  OTHER: { label: "Other", audience: "HR" },
};

/** "CANTEEN_ARREARS" / "pfEmployerShare" / "rateSource.minWage" → "Canteen arrears" / "Pf employer share" / "Rate source min wage". */
export function humanize(key: string): string {
  const words = key
    .replace(/[._-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "Item";
}

export function lineLabel(code: string, name?: unknown): string {
  if (typeof name === "string" && name.trim()) return name.trim();
  return LINE_LABELS[code] ?? LINE_LABELS[code.toUpperCase()] ?? humanize(code);
}

export function warningLabel(code: string): string {
  return WARNING_KINDS[code]?.label ?? humanize(code);
}

// ---------- Warnings ----------

/** Classify a free-text warning (current engine strings) into a kind. */
const PATTERNS: [RegExp, string][] = [
  [/minimum wage not checked/i, "MIN_WAGE_NOT_CHECKED"],
  [/minimum wage/i, "MIN_WAGE_SHORTFALL"],
  [/income[- ]tax rule/i, "TAX_RULE_MISSING"],
  [/premium .*not deducted/i, "BENEFIT_NOT_DEDUCTED"],
  [/canteen.*not deducted/i, "CANTEEN_NOT_DEDUCTED"],
  [/advance.*(deferred|postponed|not recovered)/i, "ADVANCE_DEFERRED"],
  [/\b(PT|professional tax)\b.*not applied/i, "PT_NOT_APPLIED"],
  [/\b(LWF|labour welfare)\b.*not applied/i, "LWF_NOT_APPLIED"],
  [/(no published|rule missing|missing .*rule|not published)/i, "STATUTORY_RULE_MISSING"],
  [/\bfine\b/i, "FINE_NOT_RECOVERED"],
  [/subsistence/i, "SUBSISTENCE"],
  [/arrear/i, "ARREARS"],
];

export function classifyWarning(message: string): string {
  return PATTERNS.find(([re]) => re.test(message))?.[1] ?? "OTHER";
}

function normalizeAudience(value: unknown): Audience | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase();
  if (v === "EMPLOYEE" || v === "ALL" || v === "BOTH") return "EMPLOYEE";
  if (v === "HR" || v === "INTERNAL" || v === "ADMIN") return "HR";
  return null;
}

/** One stored warning (string or `{ code, message, audience? }`) → display form; null if empty. */
export function parseWarning(raw: unknown): SlipWarning | null {
  let message = "";
  let code: string | null = null;
  let audience: Audience | null = null;
  if (typeof raw === "string") message = raw.trim();
  else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const text = o.message ?? o.text ?? o.detail;
    message = typeof text === "string" ? text.trim() : "";
    code = typeof o.code === "string" && o.code.trim() ? o.code.trim().toUpperCase() : null;
    audience = normalizeAudience(o.audience);
    if (!message && code) message = warningLabel(code);
  }
  if (!message) return null;
  code ??= classifyWarning(message);
  return { code, label: warningLabel(code), message, audience: audience ?? WARNING_KINDS[code]?.audience ?? "HR" };
}

export function parseWarnings(raw: unknown): SlipWarning[] {
  if (!Array.isArray(raw)) return raw == null ? [] : [parseWarning(raw)].filter((w): w is SlipWarning => !!w);
  return raw.map(parseWarning).filter((w): w is SlipWarning => !!w);
}

/** HR sees everything; an employee sees only EMPLOYEE-audience warnings. */
export function warningsFor<T extends { audience: Audience }>(warnings: T[], viewer: Viewer): T[] {
  return viewer === "HR" ? warnings : warnings.filter((w) => w.audience === "EMPLOYEE");
}

/**
 * Server-side redaction for a non-payroll viewer: the stored componentsJson
 * with `warnings` reduced to the ones meant for the employee (kept in their
 * stored form). Everything else is returned unchanged.
 */
export function redactForEmployee<T>(componentsJson: T): T {
  if (!componentsJson || typeof componentsJson !== "object" || Array.isArray(componentsJson)) return componentsJson;
  const json = componentsJson as Record<string, unknown>;
  if (!("warnings" in json)) return componentsJson;
  const list = Array.isArray(json.warnings) ? json.warnings : [json.warnings];
  const kept = list.filter((w) => parseWarning(w)?.audience === "EMPLOYEE");
  const rest = { ...json };
  delete rest.warnings;
  return (kept.length ? { ...rest, warnings: kept } : rest) as T;
}

// ---------- Payslip ----------

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const isNum = (v: unknown): boolean =>
  (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
const round2 = (n: number) => Math.round(n * 100) / 100;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function formatDetail(key: string, value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(round2(value));
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    if (!value.length) return null;
    if (key === "fineRecoveries") {
      // A negative amount is a refund of a fine lowered on appeal.
      return value.map((v) => {
        const f = obj(v) ?? {};
        const amount = round2(num(f.amount));
        if (amount < 0) return `case ${String(f.caseNo ?? "?")}: refund ${round2(-amount)}`;
        return `case ${String(f.caseNo ?? "?")}: ${amount}${isNum(f.outstandingAfter) ? ` (outstanding ${round2(num(f.outstandingAfter))})` : ""}`;
      }).join(" · ");
    }
    return value.map((v) => (v && typeof v === "object" ? formatDetail("", v) : String(v))).join(" · ");
  }
  const o = obj(value);
  if (o) {
    if (key === "minWage") {
      if (o.checked === false) return `not checked${typeof o.reason === "string" ? `: ${o.reason}` : ""}`;
      if (o.checked === true) {
        const category = [o.industry, o.zone, o.skillCategory].filter((v) => typeof v === "string" && v).join(" / ");
        const short = num(o.shortfall) > 0 ? ` · shortfall ${round2(num(o.shortfall))}` : " · at or above minimum";
        return `checked${category ? ` (${category})` : ""} · required ${round2(num(o.required))} · earned ${round2(num(o.earned))}${short}`;
      }
    }
    if (key === "suspension") {
      const days = Array.isArray(o.days) ? o.days.length : 0;
      const cases = Array.isArray(o.cases) ? o.cases.join(", ") : "";
      return `${days} day${days === 1 ? "" : "s"}${cases ? ` · case ${cases}` : ""}${o.countsAsLop === true ? " · withheld as loss of pay" : o.countsAsLop === false ? " · paid" : ""}`;
    }
    return Object.entries(o).map(([k, v]) => `${humanize(k)}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ");
  }
  return JSON.stringify(value);
}

export interface SlipInput { grossEarnings?: unknown; componentsJson?: unknown }

export function parsePayslip(slip: SlipInput, viewer: Viewer = "HR"): PayslipView {
  const json = obj(slip.componentsJson) ?? {};
  const statutory = obj(json.statutory);
  const cost = obj(json.cost);
  const version: 1 | 2 | 3 = statutory || "warnings" in json || "employerBenefits" in json ? 3 : cost || "policyId" in json ? 2 : 1;

  const earnings: SlipLine[] = [];
  const deductions: SlipLine[] = [];
  const otherLines: SlipLine[] = [];
  const employer: Amount[] = [];
  for (const raw of Array.isArray(json.lines) ? json.lines : []) {
    const l = obj(raw);
    if (!l) continue;
    const code = typeof l.code === "string" && l.code ? l.code : "LINE";
    const type = typeof l.type === "string" ? l.type.toUpperCase() : "";
    const line = { code, label: lineLabel(code, l.name), type, amount: num(l.amount) };
    if (type === "EARNING") earnings.push(line);
    else if (type === "DEDUCTION") deductions.push(line);
    else if (type === "EMPLOYER" || type === "EMPLOYER_CONTRIBUTION") employer.push({ code, label: line.label, amount: line.amount });
    else otherLines.push(line);
  }
  const gross = slip.grossEarnings !== undefined && slip.grossEarnings !== null ? num(slip.grossEarnings) : round2(earnings.reduce((s, l) => s + l.amount, 0));
  const lop = round2(deductions.filter((l) => l.code === "LOP").reduce((s, l) => s + l.amount, 0));

  // Employer contributions. A published statutory rule's breakdown (v3) wins
  // over the policy's single PF / ESI figure, so nothing is counted twice.
  const add = (code: string, amount: unknown, label?: string) => {
    if (!isNum(amount) || num(amount) === 0) return;
    employer.push({ code, label: label ?? EMPLOYER_LABELS[code] ?? humanize(code), amount: round2(num(amount)) });
  };
  const pfBreakdown = !!statutory && isNum(statutory.pfEmployerShare);
  const esiFromRule = !!statutory && isNum(statutory.esiEmployer);
  if (pfBreakdown) for (const key of ["pfEmployerShare", "eps", "edli", "adminCharges"]) add(key, statutory![key]);
  else if (cost) add("cost.pf", cost.pf);
  if (esiFromRule) add("esiEmployer", statutory!.esiEmployer);
  else if (cost) add("cost.esi", cost.esi);
  const lwfEmployer = statutory && isNum(statutory.lwfEmployer) ? num(statutory.lwfEmployer) : 0;
  add("lwfEmployer", lwfEmployer);
  // The policy's provisions include the employer LWF when a published LWF rule applied.
  if (cost && isNum(cost.fixed)) add("cost.fixed", Math.max(0, round2(num(cost.fixed) - lwfEmployer)));
  for (const raw of Array.isArray(json.employerBenefits) ? json.employerBenefits : []) {
    const b = obj(raw);
    if (!b) continue;
    const name = typeof b.name === "string" && b.name ? b.name : typeof b.code === "string" ? humanize(b.code) : "Benefit";
    add(`benefit:${typeof b.code === "string" ? b.code : name}`, b.employer, `Employer share · ${name}`);
  }
  // Future-proof: an explicit list of employer contributions.
  for (const raw of Array.isArray(json.employerContributions) ? json.employerContributions : []) {
    const c = obj(raw);
    if (!c) continue;
    const code = typeof c.code === "string" && c.code ? c.code : "EMPLOYER";
    add(code, c.amount, typeof c.name === "string" && c.name ? c.name : EMPLOYER_LABELS[code] ?? humanize(code));
  }
  const employerRecorded = !!statutory || !!cost || employer.length > 0;
  const employerTotal = round2(employer.reduce((s, e) => s + e.amount, 0));

  const statDetails: Detail[] = [];
  const statInternal: Detail[] = [];
  if (statutory) {
    for (const [key, value] of Object.entries(statutory)) {
      if (STATUTORY_LINE_KEYS.has(key) || key in EMPLOYER_LABELS) continue;
      if (key === "rateSource") {
        for (const [k, v] of Object.entries(obj(value) ?? {})) {
          const text = formatDetail(k, v);
          if (text) statInternal.push({ code: `rateSource.${k}`, label: STATUTORY_LABELS[`rateSource.${k}`] ?? `${humanize(k)} source`, value: text });
        }
        continue;
      }
      const text = formatDetail(key, value);
      if (!text) continue;
      const detail = { code: key, label: STATUTORY_LABELS[key] ?? humanize(key), value: text };
      (STATUTORY_PUBLIC_KEYS.has(key) ? statDetails : statInternal).push(detail);
    }
  }

  const extras: Detail[] = [];
  if (viewer === "HR") {
    for (const [key, value] of Object.entries(json)) {
      if (ROOT_KEYS.has(key) || (key === "minWage" && statutory && "minWage" in statutory)) continue;
      const text = formatDetail(key, value);
      if (text) extras.push({ code: key, label: EXTRA_LABELS[key] ?? humanize(key), value: text });
    }
  }

  const scheduleCtc = cost && isNum(cost.monthly) ? { monthly: num(cost.monthly), annual: num(cost.annual) } : null;
  return {
    version, earnings, deductions, otherLines, gross, lop,
    employer, employerTotal, employerRecorded,
    ctc: employerRecorded ? round2(gross - lop + employerTotal) : null,
    scheduleCtc,
    statutory: statDetails,
    statutoryInternal: viewer === "HR" ? statInternal : [],
    extras,
    warnings: warningsFor(parseWarnings(json.warnings), viewer),
  };
}

// ---------- Run summary ----------

export interface RunSlipInput extends SlipInput { id: string; employeeCode?: string }

export interface RunSummary {
  slips: number;
  slipsWithWarnings: number;
  warningCount: number;
  /** Number of slips carrying each warning kind. */
  byKind: { code: string; label: string; slips: number }[];
  /** Run warnings not tied to a payslip (e.g. employees outside this payroll). */
  runWarnings: SlipWarning[];
  /** Warnings the run recorded in total (totalsJson.warningCount), when stored. */
  recordedWarningCount: number | null;
  gross: number;
  employer: Amount[];
  employerTotal: number;
  /** Gross after LOP plus employer contributions, over slips that record employer data. */
  ctc: number;
  slipsWithoutEmployerData: number;
  calculationVersion: number | null;
}

export function summarizeRun(slips: RunSlipInput[], totalsJson?: unknown, viewer: Viewer = "HR"): RunSummary {
  const kinds = new Map<string, { code: string; label: string; slips: number }>();
  const employer = new Map<string, Amount>();
  let slipsWithWarnings = 0, warningCount = 0, gross = 0, employerTotal = 0, ctc = 0, missing = 0;
  for (const slip of slips) {
    const view = parsePayslip(slip, viewer);
    if (view.warnings.length) slipsWithWarnings++;
    warningCount += view.warnings.length;
    for (const code of new Set(view.warnings.map((w) => w.code))) {
      const kind = kinds.get(code) ?? { code, label: warningLabel(code), slips: 0 };
      kind.slips++;
      kinds.set(code, kind);
    }
    gross += view.gross;
    if (!view.employerRecorded) missing++;
    else ctc += view.ctc ?? 0;
    for (const e of view.employer) {
      // Group benefit enrolments under one heading at run level.
      const code = e.code.startsWith("benefit:") ? "benefits" : e.code;
      const row = employer.get(code) ?? { code, label: code === "benefits" ? "Employer share · benefits" : e.label, amount: 0 };
      row.amount = round2(row.amount + e.amount);
      employer.set(code, row);
      employerTotal += e.amount;
    }
  }
  const totals = obj(totalsJson) ?? {};
  const codes = slips.map((s) => s.employeeCode).filter((c): c is string => !!c);
  const runWarnings = viewer === "HR"
    ? parseWarnings(totals.warnings).filter((w) => !codes.some((c) => w.message.startsWith(`${c}: `)))
    : [];
  return {
    slips: slips.length, slipsWithWarnings, warningCount,
    byKind: [...kinds.values()].sort((a, b) => b.slips - a.slips || a.label.localeCompare(b.label)),
    runWarnings,
    recordedWarningCount: isNum(totals.warningCount) ? num(totals.warningCount) : null,
    gross: round2(gross), employer: [...employer.values()], employerTotal: round2(employerTotal), ctc: round2(ctc),
    slipsWithoutEmployerData: missing,
    calculationVersion: isNum(totals.calculationVersion) ? num(totals.calculationVersion) : null,
  };
}
