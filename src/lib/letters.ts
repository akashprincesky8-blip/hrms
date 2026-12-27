import type { IssuedLetter, Prisma } from "@prisma/client";
import { ApiError } from "./errors";
import { lockKey } from "./db-lock";

/**
 * Company letters (offer, appointment, show-cause, warning, relieving...).
 *
 * Templates are plain text with {{placeholders}}; a letter is rendered once
 * and stored as an IssuedLetter, an immutable copy of what was sent. Rendered
 * text is shown as text (never as HTML), so values need no escaping here.
 */

type Tx = Prisma.TransactionClient;

export const LETTER_KINDS = [
  "OFFER", "APPOINTMENT", "CONFIRMATION", "INCREMENT", "SHOW_CAUSE", "WARNING", "SUSPENSION",
  "TERMINATION", "APPEAL_DECISION", "RELIEVING", "EXPERIENCE", "OTHER",
] as const;
export type LetterKind = (typeof LETTER_KINDS)[number];

export type LetterVars = Record<string, string | number | null | undefined>;

const PLACEHOLDER = /\{\{\s*([a-zA-Z][a-zA-Z0-9_.]*)\s*\}\}/g;

/** Names used in a template, in order of first use. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/** Placeholders the variables do not fill (null/undefined/empty count as missing). */
export function missingVars(text: string, vars: LetterVars): string[] {
  return placeholdersOf(text).filter((name) => vars[name] === undefined || vars[name] === null || vars[name] === "");
}

/**
 * Fill {{name}} placeholders. With `strict` (the default) a missing value is an
 * error, so an incomplete letter is never issued.
 */
export function renderTemplate(text: string, vars: LetterVars, options: { strict?: boolean } = {}): string {
  const strict = options.strict ?? true;
  if (strict) {
    const missing = missingVars(text, vars);
    if (missing.length) throw new ApiError(400, `Fill these letter fields first: ${missing.join(", ")}`);
  }
  return text.replace(PLACEHOLDER, (_, name: string) => {
    const value = vars[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A date as letters print it: "26 Dec 2026". Date-only values are stored as
 * UTC midnight, so the UTC calendar day is used; no Intl, so the text is the
 * same on every server.
 */
export function letterDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = typeof value === "string" ? new Date(value.length === 10 ? `${value}T00:00:00Z` : value) : value;
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getUTCDate()).padStart(2, "0")} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Next reference number like "OFFER/2026/0007", unique per company. */
export async function nextLetterRef(tx: Tx, companyId: string, kind: string, on: Date): Promise<string> {
  const prefix = `${kind}/${on.getUTCFullYear()}/`;
  // Serialise numbering per company and prefix.
  await lockKey(tx, `letter:${companyId}:${prefix}`);
  const count = await tx.issuedLetter.count({ where: { companyId, refNo: { startsWith: prefix } } });
  return `${prefix}${String(count + 1).padStart(4, "0")}`;
}

export interface IssueLetterInput {
  companyId: string;
  kind: LetterKind | string;
  issuedById: string;
  /** A LetterTemplate id, or inline subject/body when no template is used. */
  templateId?: string | null;
  subject?: string;
  body?: string;
  vars: LetterVars;
  employeeId?: string | null;
  recipient?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  issuedOn: Date;
}

/** Render and store a letter; `refNo` and `issuedOn` are available as {{refNo}} / {{date}}. */
export async function issueLetter(tx: Tx, input: IssueLetterInput): Promise<IssuedLetter> {
  let subject = input.subject;
  let body = input.body;
  let templateId: string | null = null;
  if (input.templateId) {
    const template = await tx.letterTemplate.findFirst({ where: { id: input.templateId, companyId: input.companyId, isActive: true } });
    if (!template) throw new ApiError(404, "Letter template not found or inactive");
    if (template.kind !== input.kind) throw new ApiError(400, `Choose a ${input.kind.toLowerCase().replace(/_/g, " ")} template`);
    subject = template.subject;
    body = template.body;
    templateId = template.id;
  }
  if (!subject || !body) throw new ApiError(400, "Choose a letter template or write the letter");
  const refNo = await nextLetterRef(tx, input.companyId, input.kind, input.issuedOn);
  const vars: LetterVars = { ...input.vars, refNo, date: letterDate(input.issuedOn) };
  return tx.issuedLetter.create({
    data: {
      companyId: input.companyId, templateId, kind: input.kind, refNo,
      subject: renderTemplate(subject, vars), body: renderTemplate(body, vars),
      employeeId: input.employeeId ?? null, recipient: input.recipient ?? null,
      entityType: input.entityType ?? null, entityId: input.entityId ?? null,
      issuedOn: input.issuedOn, issuedById: input.issuedById,
    },
  });
}

// ---------- Additions for the template manager and disciplinary letters ----------
// (The functions above are used by other modules; keep their signatures stable.)

export function isLetterKind(value: unknown): value is LetterKind {
  return typeof value === "string" && (LETTER_KINDS as readonly string[]).includes(value);
}

/**
 * Kinds that are only issued from a disciplinary case (show-cause, the
 * decision, the appeal decision), never as a free-standing letter.
 */
export const DISCIPLINARY_LETTER_KINDS = ["SHOW_CAUSE", "WARNING", "SUSPENSION", "TERMINATION", "APPEAL_DECISION"] as const satisfies readonly LetterKind[];

export interface LetterVariable {
  name: string;
  label: string;
  /** Who fills it: "auto" = always filled by the system; "module" = passed by the module issuing the letter (may be absent). */
  source: "auto" | "module";
}

const v = (name: string, label: string, source: LetterVariable["source"] = "auto"): LetterVariable => ({ name, label, source });

/** Filled for every letter: the reference and date, the company, and (when the letter is addressed to an employee) the employee. */
export const COMMON_LETTER_VARIABLES: LetterVariable[] = [
  v("refNo", "Letter reference number, e.g. SHOW_CAUSE/2026/0001"),
  v("date", "Issue date, e.g. 26 Dec 2026"),
  v("companyName", "Company name"),
  v("employeeName", "Employee full name"),
  v("firstName", "Employee first name"),
  v("lastName", "Employee last name"),
  v("employeeCode", "Employee code"),
  v("designation", "Designation (blank if none)"),
  v("department", "Department (blank if none)"),
  v("plant", "Plant / location (blank if none)"),
  v("joiningDate", "Date of joining, e.g. 01 Apr 2022"),
];

const CASE_VARS = [
  v("caseNo", "Disciplinary case number, e.g. DC/2026/0001"),
  v("category", "Misconduct category"),
  v("incidentDate", "Incident date, e.g. 22 Dec 2026"),
  v("allegation", "Allegation as put to the employee"),
];
const DECISION_VARS = [
  ...CASE_VARS,
  v("action", "Action decided, e.g. Written warning"),
  v("actionFrom", "Action effective from (a date, or N/A)"),
  v("actionTo", "Action effective to (a date, or N/A)"),
  v("fineAmount", "Fine amount (or N/A)"),
  v("actionSummary", "Action, with the fine amount when there is one, e.g. Fine of INR 250.00"),
  v("decisionNote", "Reasons for the decision"),
  v("appealBy", "Last date to appeal, e.g. 10 Jan 2027"),
  v("appealDays", "Appeal window in days"),
];

/**
 * Placeholders available per letter kind, beyond COMMON_LETTER_VARIABLES.
 * Names are flat (employeeName, not employee.name). With strict rendering a
 * placeholder that has no value stops the letter, so a template should only
 * use the names listed for its kind.
 */
export const LETTER_VARIABLES: Record<LetterKind, LetterVariable[]> = {
  OFFER: [v("candidateName", "Candidate name", "module"), v("designation", "Offered designation", "module"), v("joiningDate", "Joining date", "module"), v("ctcAnnual", "Annual CTC", "module"), v("validUntil", "Offer valid until", "module")],
  APPOINTMENT: [v("ctcAnnual", "Annual CTC", "module"), v("probationMonths", "Probation in months", "module")],
  CONFIRMATION: [v("confirmedOn", "Confirmation date", "module")],
  INCREMENT: [v("effectiveFrom", "Effective from", "module"), v("ctcAnnual", "New annual CTC", "module")],
  SHOW_CAUSE: [...CASE_VARS, v("replyBy", "Reply due by, e.g. 02 Jan 2027"), v("replyDays", "Reply window in days")],
  WARNING: DECISION_VARS,
  SUSPENSION: DECISION_VARS,
  TERMINATION: DECISION_VARS,
  APPEAL_DECISION: [
    ...CASE_VARS,
    v("appealFiledOn", "Date the appeal was filed"),
    v("appealOutcome", "Upheld / Modified / Rejected"),
    v("appealDecision", "Reasons for the appeal decision"),
    v("originalAction", "Action under appeal"),
    v("action", "Action after the appeal"),
    v("actionFrom", "Effective from (or N/A)"),
    v("actionTo", "Effective to (or N/A)"),
    v("fineAmount", "Fine amount (or N/A)"),
  ],
  RELIEVING: [v("lastWorkingDay", "Last working day", "module")],
  EXPERIENCE: [v("lastWorkingDay", "Last working day", "module")],
  OTHER: DECISION_VARS,
};

/** Every variable a template of this kind may use. */
export function variablesFor(kind: LetterKind): LetterVariable[] {
  const byName = new Map<string, LetterVariable>();
  for (const variable of [...COMMON_LETTER_VARIABLES, ...LETTER_VARIABLES[kind]]) if (!byName.has(variable.name)) byName.set(variable.name, variable);
  return [...byName.values()];
}

/** Example values for previews (ASCII only). */
export const SAMPLE_LETTER_VARS: LetterVars = {
  refNo: "KIND/2026/0001", date: "15 Jan 2026", companyName: "Sample Industries Pvt Ltd",
  employeeName: "Asha Rao", firstName: "Asha", lastName: "Rao", employeeCode: "EMP001", designation: "Machine Operator",
  department: "Production", plant: "Plant 1", joiningDate: "01 Apr 2022",
  caseNo: "DC/2026/0001", category: "Absence without leave", incidentDate: "05 Jan 2026",
  allegation: "You were absent from duty on 05-01-2026 without leave or intimation.",
  replyBy: "22 Jan 2026", replyDays: 7, action: "Written warning", actionSummary: "Written warning", actionFrom: "N/A", actionTo: "N/A", fineAmount: "N/A",
  decisionNote: "Your reply was considered and found unsatisfactory.", appealBy: "14 Feb 2026", appealDays: 15,
  appealFiledOn: "01 Feb 2026", appealOutcome: "Rejected", appealDecision: "No new facts were brought out in the appeal.", originalAction: "Written warning",
  candidateName: "Asha Rao", ctcAnnual: "360000", validUntil: "2026-01-31", probationMonths: 6, confirmedOn: "2026-10-01",
  effectiveFrom: "2026-04-01", lastWorkingDay: "2026-03-31",
};

/**
 * Built-in wording used when the company has no active template of a kind.
 * Plain ASCII text; only variables that are always filled for the kind.
 */
export const DEFAULT_LETTER_TEMPLATES: Partial<Record<LetterKind, { subject: string; body: string }>> = {
  SHOW_CAUSE: {
    subject: "Show-cause notice {{refNo}} ({{caseNo}})",
    body: [
      "Subject: Show-cause notice (case {{caseNo}})", "",
      "It has been reported that on {{incidentDate}}: {{allegation}}", "",
      "This, if proved, amounts to misconduct ({{category}}). You are hereby asked to explain in writing, on or before {{replyBy}}, why disciplinary action should not be taken against you.",
      "If no reply is received by that date, it will be presumed that you have nothing to say and the matter will be decided on the record.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
  WARNING: {
    subject: "Warning letter {{refNo}} ({{caseNo}})",
    body: [
      "Subject: {{action}}", "",
      "With reference to case {{caseNo}} concerning the incident of {{incidentDate}}, your explanation and the record have been considered.",
      "{{decisionNote}}", "",
      "Action: {{actionSummary}}.",
      "You are advised to be careful in future. A repetition may lead to stricter action.",
      "You may appeal against this decision on or before {{appealBy}}.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
  SUSPENSION: {
    subject: "Suspension order {{refNo}} ({{caseNo}})",
    body: [
      "Subject: Suspension", "",
      "With reference to case {{caseNo}} concerning the incident of {{incidentDate}}, your explanation and the record have been considered.",
      "{{decisionNote}}", "",
      "You are suspended from {{actionFrom}} to {{actionTo}}.",
      "You may appeal against this decision on or before {{appealBy}}.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
  TERMINATION: {
    subject: "Termination order {{refNo}} ({{caseNo}})",
    body: [
      "Subject: Termination of service", "",
      "With reference to case {{caseNo}} concerning the incident of {{incidentDate}}, your explanation and the record have been considered.",
      "{{decisionNote}}", "",
      "It has been decided to terminate your services. HR will inform you of your last working day and the full and final settlement.",
      "You may appeal against this decision on or before {{appealBy}}.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
  APPEAL_DECISION: {
    subject: "Decision on appeal {{refNo}} ({{caseNo}})",
    body: [
      "Subject: Decision on your appeal dated {{appealFiledOn}}", "",
      "Your appeal against the action \"{{originalAction}}\" in case {{caseNo}} has been considered.",
      "Outcome: {{appealOutcome}}.", "{{appealDecision}}", "",
      "Action now in force: {{action}}.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
  OTHER: {
    subject: "Disciplinary order {{refNo}} ({{caseNo}})",
    body: [
      "Subject: {{action}}", "",
      "With reference to case {{caseNo}} concerning the incident of {{incidentDate}}, your explanation and the record have been considered.",
      "{{decisionNote}}", "",
      "Action: {{action}}, effective {{actionFrom}}.",
      "You may appeal against this decision on or before {{appealBy}}.", "",
      "For {{companyName}}",
    ].join("\n"),
  },
};

/** `templateId` value that asks for the built-in wording even when the company has templates of the kind. */
export const BUILT_IN_TEMPLATE = "builtin";

/**
 * The wording to issue for a kind: the given template (must be active and of
 * that kind), else the company's first active template of the kind by name,
 * else the built-in default. `useCompanyTemplate: false` skips the company
 * lookup (used for OTHER, which is a catch-all kind); `templateId:
 * BUILT_IN_TEMPLATE` picks the built-in default directly.
 */
export async function resolveLetterTemplate(
  tx: Pick<Tx, "letterTemplate">,
  companyId: string,
  kind: LetterKind,
  options: { templateId?: string | null; useCompanyTemplate?: boolean } = {},
): Promise<{ templateId: string } | { subject: string; body: string }> {
  if (options.templateId === BUILT_IN_TEMPLATE) {
    const builtIn = DEFAULT_LETTER_TEMPLATES[kind];
    if (!builtIn) throw new ApiError(400, `There is no built-in wording for a ${kind.toLowerCase().replace(/_/g, " ")} letter; choose a template`);
    return { ...builtIn };
  }
  if (options.templateId) {
    const template = await tx.letterTemplate.findFirst({ where: { id: options.templateId, companyId, isActive: true }, select: { id: true, kind: true } });
    if (!template) throw new ApiError(404, "Letter template not found or inactive");
    if (template.kind !== kind) throw new ApiError(400, `Choose a ${kind.toLowerCase().replace(/_/g, " ")} template`);
    return { templateId: template.id };
  }
  if (options.useCompanyTemplate ?? true) {
    const template = await tx.letterTemplate.findFirst({ where: { companyId, kind, isActive: true }, orderBy: { name: "asc" }, select: { id: true } });
    if (template) return { templateId: template.id };
  }
  const fallback = DEFAULT_LETTER_TEMPLATES[kind];
  if (!fallback) throw new ApiError(400, `Create an active ${kind.toLowerCase().replace(/_/g, " ")} letter template first`);
  return { ...fallback };
}

/** Placeholders of the resolved wording that `vars` (plus refNo/date, filled on issue) would leave empty. */
export async function letterGaps(
  tx: Pick<Tx, "letterTemplate">,
  companyId: string,
  wording: { templateId: string } | { subject: string; body: string },
  vars: LetterVars,
): Promise<string[]> {
  let text: string;
  if ("templateId" in wording) {
    const template = await tx.letterTemplate.findFirst({ where: { id: wording.templateId, companyId }, select: { subject: true, body: true } });
    text = template ? `${template.subject}\n${template.body}` : "";
  } else text = `${wording.subject}\n${wording.body}`;
  return missingVars(text, { ...vars, refNo: "x", date: "x" });
}

/**
 * Refuse, before issuing, wording that `vars` cannot fill, with a message HR
 * can act on: which template, which placeholders, and where to fix it.
 */
export async function assertLetterFillable(
  tx: Pick<Tx, "letterTemplate">,
  companyId: string,
  kind: LetterKind,
  wording: { templateId: string } | { subject: string; body: string },
  vars: LetterVars,
): Promise<void> {
  const gaps = await letterGaps(tx, companyId, wording, vars);
  if (!gaps.length) return;
  const fields = gaps.map((name) => `{{${name}}}`).join(", ");
  const label = kind.toLowerCase().replace(/_/g, " ");
  if ("templateId" in wording) {
    const template = await tx.letterTemplate.findFirst({ where: { id: wording.templateId, companyId }, select: { name: true } });
    throw new ApiError(400, `The ${label} template "${template?.name ?? "selected"}" uses ${fields}, which HRMS cannot fill. Edit the template in Settings → Letter templates, or choose "Built-in wording".`);
  }
  throw new ApiError(400, `The ${label} letter needs ${fields}; fill them in first`);
}

/** Employee and company values for COMMON_LETTER_VARIABLES (refNo/date are added by issueLetter). */
export async function employeeLetterVars(tx: Pick<Tx, "employee" | "company">, companyId: string, employeeId?: string | null): Promise<LetterVars> {
  const company = await tx.company.findUnique({ where: { id: companyId }, select: { name: true } });
  const vars: LetterVars = { companyName: company?.name ?? "" };
  if (!employeeId) return vars;
  const e = await tx.employee.findFirst({
    where: { id: employeeId, companyId },
    select: { firstName: true, lastName: true, employeeCode: true, dateOfJoining: true, designation: { select: { title: true } }, department: { select: { name: true } }, location: { select: { name: true } } },
  });
  if (!e) throw new ApiError(404, "Employee not found");
  return {
    ...vars,
    employeeName: [e.firstName, e.lastName].filter(Boolean).join(" ").trim(),
    firstName: e.firstName, lastName: e.lastName, employeeCode: e.employeeCode,
    designation: e.designation?.title ?? "", department: e.department?.name ?? "", plant: e.location?.name ?? "",
    joiningDate: letterDate(e.dateOfJoining),
  };
}
