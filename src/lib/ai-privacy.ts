/**
 * Pseudonymisation for Nypun AI.
 *
 * The model runs at a third party, so employee personal data never leaves the
 * server in clear: names, employee codes, e-mail addresses, phone numbers,
 * PAN, Aadhaar, bank account numbers and IFSC codes are replaced by stable
 * placeholders ([PERSON_1], [EMP_1], [EMAIL_1], [PHONE_1], [PAN_1],
 * [AADHAAR_1], [ACCOUNT_1], [IFSC_1]) before a prompt is sent, and the
 * placeholders in the reply are mapped back before the user sees it.
 *
 * "Stable": within one request the same value always gets the same
 * placeholder, and a registered employee's name and code share a number
 * ([PERSON_3] is [EMP_3]) so the model can still relate them. The mapping
 * lives only in memory for the request; nothing is stored.
 *
 * Known people are registered up front (the employees the caller may see);
 * structured identifiers are also caught by pattern wherever they appear,
 * including in what the user types.
 */

export type TokenKind = "PERSON" | "EMP" | "EMAIL" | "PHONE" | "PAN" | "AADHAAR" | "ACCOUNT" | "IFSC";

export interface PersonInput {
  name?: string | null;
  code?: string | null;
  email?: string | null;
  phone?: string | null;
}

// Order matters: longer / more specific identifiers first.
const PATTERNS: { kind: TokenKind; re: RegExp; key: (match: string) => string }[] = [
  { kind: "EMAIL", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, key: (m) => m.toLowerCase() },
  { kind: "PAN", re: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, key: (m) => m.toUpperCase() },
  { kind: "IFSC", re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/gi, key: (m) => m.toUpperCase() },
  { kind: "PHONE", re: /(?:\+91[ -]?|\b0|\b)[6-9][0-9]{4}[ -]?[0-9]{5}\b/g, key: (m) => m.replace(/\D/g, "").slice(-10) },
  { kind: "AADHAAR", re: /\b[2-9][0-9]{3}[ -]?[0-9]{4}[ -]?[0-9]{4}\b/g, key: (m) => m.replace(/\D/g, "") },
  { kind: "ACCOUNT", re: /\b[0-9]{9,18}\b/g, key: (m) => m },
];

const TOKEN_RE = /\[?\b(PERSON|EMP|EMAIL|PHONE|PAN|AADHAAR|ACCOUNT|IFSC)_(\d+)\b\]?/g;

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normName = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

export class Pseudonymiser {
  private readonly byKey = new Map<string, string>(); // "KIND:normalised value" -> token
  private readonly original = new Map<string, string>(); // token -> value shown to the user
  private readonly counters = new Map<TokenKind, number>();
  private literal: RegExp | null = null;
  private literalDirty = true;
  private readonly literals = new Map<string, string>(); // normalised name/code -> token

  private next(kind: TokenKind): number {
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    return n;
  }

  /**
   * Placeholder for a value, created on first sight. `index` asks for a given
   * number (a person's name and code share one); it is used only while that
   * placeholder is still free, so two values never share a placeholder.
   */
  token(kind: TokenKind, value: string, key = value, index?: number): string {
    const mapKey = `${kind}:${key}`;
    const existing = this.byKey.get(mapKey);
    if (existing) return existing;
    let n = index !== undefined && !this.original.has(`[${kind}_${index}]`) ? index : this.next(kind);
    while (this.original.has(`[${kind}_${n}]`)) n = this.next(kind);
    if (n > (this.counters.get(kind) ?? 0)) this.counters.set(kind, n);
    const token = `[${kind}_${n}]`;
    this.byKey.set(mapKey, token);
    this.original.set(token, value);
    return token;
  }

  /** Register an employee: name and code share one number; e-mail and phone get their own. */
  addPerson(person: PersonInput): { name: string | null; code: string | null } {
    const name = person.name?.trim().replace(/\s+/g, " ") || null;
    const code = person.code?.trim() || null;
    const useName = !!name && name.length >= 3;
    // Very short or short all-digit codes would also match ordinary numbers.
    const useCode = !!code && code.length >= 3 && (/\D/.test(code) || code.length >= 4);
    // One number for both, free in both series (two people may share a name: the
    // name keeps its first placeholder, the code still gets its own).
    let n = Math.max(this.counters.get("PERSON") ?? 0, this.counters.get("EMP") ?? 0) + 1;
    while (this.original.has(`[PERSON_${n}]`) || this.original.has(`[EMP_${n}]`)) n++;
    const nameToken = useName ? this.token("PERSON", name!, normName(name!), n) : null;
    const codeToken = useCode ? this.token("EMP", code!, code!.toLowerCase(), n) : null;
    if (nameToken) this.literals.set(normName(name!), nameToken);
    if (codeToken) this.literals.set(code!.toLowerCase(), codeToken);
    if (person.email?.trim()) this.token("EMAIL", person.email.trim(), person.email.trim().toLowerCase());
    if (person.phone?.trim()) {
      const digits = person.phone.replace(/\D/g, "").slice(-10);
      if (digits.length >= 7) this.token("PHONE", person.phone.trim(), digits);
    }
    this.literalDirty = true;
    return { name: nameToken, code: codeToken };
  }

  private literalPattern(): RegExp | null {
    if (this.literalDirty) {
      const values = [...this.literals.keys()].sort((a, b) => b.length - a.length).map((value) => escapeRe(value).replace(/ /g, "\\s+"));
      this.literal = values.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${values.join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
      this.literalDirty = false;
    }
    return this.literal;
  }

  /** Text with every known person and every recognisable identifier replaced. */
  scrub(text: string): string {
    let out = text;
    const literal = this.literalPattern();
    if (literal) out = out.replace(literal, (match) => this.literals.get(normName(match)) ?? match);
    for (const { kind, re, key } of PATTERNS) {
      out = out.replace(re, (match) => this.token(kind, match, key(match)));
    }
    return out;
  }

  /** Model output with placeholders mapped back; unknown placeholders are left as written. */
  restore(text: string): string {
    return text.replace(TOKEN_RE, (match, kind: string, n: string) => this.original.get(`[${kind}_${n}]`) ?? match);
  }

  /** Number of values replaced so far (for tests and diagnostics). */
  get size(): number {
    return this.original.size;
  }
}

/** One line for system prompts so the model keeps placeholders intact. */
export const PLACEHOLDER_RULE =
  "- People and personal identifiers appear as placeholders such as [PERSON_1], [EMP_1], [EMAIL_1] or [PHONE_1]. Use them exactly as written when you refer to someone; never guess who they are.";
