/** Shared by the letter template routes (not a route file). */
import { z } from "zod";
import type { LetterTemplate } from "@prisma/client";
import { LETTER_KINDS, placeholdersOf, variablesFor, type LetterKind } from "@/lib/letters";

export const templateFields = {
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(300),
  body: z.string().trim().min(1).max(20000),
  isActive: z.boolean(),
};

export const createTemplateSchema = z.object({ kind: z.enum(LETTER_KINDS), ...templateFields, isActive: templateFields.isActive.default(true) });
export const updateTemplateSchema = z.object({
  name: templateFields.name.optional(), subject: templateFields.subject.optional(), body: templateFields.body.optional(), isActive: templateFields.isActive.optional(),
}).refine((d) => Object.keys(d).length > 0, "Nothing to change");

/** Placeholders the kind does not document (likely typos: they would stop the letter at issue time). */
export function unknownPlaceholders(kind: LetterKind, subject: string, body: string): string[] {
  const known = new Set(variablesFor(kind).map((v) => v.name));
  return placeholdersOf(`${subject}\n${body}`).filter((name) => !known.has(name));
}

export function presentTemplate(t: LetterTemplate) {
  return {
    id: t.id, kind: t.kind, name: t.name, subject: t.subject, body: t.body, isActive: t.isActive, version: t.version,
    createdAt: t.createdAt, updatedAt: t.updatedAt,
    placeholders: placeholdersOf(`${t.subject}\n${t.body}`),
    unknownPlaceholders: (LETTER_KINDS as readonly string[]).includes(t.kind) ? unknownPlaceholders(t.kind as LetterKind, t.subject, t.body) : [],
  };
}
