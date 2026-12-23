import type { IssuedLetter, Prisma } from "@prisma/client";
import { ApiError } from "./errors";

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

/** Next reference number like "OFFER/2026/0007", unique per company. */
export async function nextLetterRef(tx: Tx, companyId: string, kind: string, on: Date): Promise<string> {
  const prefix = `${kind}/${on.getUTCFullYear()}/`;
  // Serialise numbering per company and prefix.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`letter:${companyId}:${prefix}`}))`;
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
  const vars: LetterVars = { ...input.vars, refNo, date: input.issuedOn.toISOString().slice(0, 10) };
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
