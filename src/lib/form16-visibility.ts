import type { Form16Status, Prisma, PrismaClient } from "@prisma/client";

/**
 * Form 16 Part A (the TRACES certificate) is stored as an ordinary employee
 * Document and linked from `Form16.partADocumentId`. Until that Form 16 is
 * RELEASED the employee must not see, list or download the document through
 * any self-service path (documents API and page, expiry notices, ...).
 *
 * A document is hidden from its employee when:
 *   - it is the Part A of at least one Form 16 that is not RELEASED (the link
 *     is checked on Form16.partADocumentId, not on the label), or
 *   - no Form 16 links it but its category is the reserved Part A label
 *     ("Form 16 Part A ..."): HR has uploaded it and not attached it yet, or
 *     it is an old Part A that a newer upload replaced.
 * HR and administrators are not affected; callers apply this only to self
 * access. Employees cannot upload under the reserved label themselves.
 */

export const FORM16_PART_A_CATEGORY = "Form 16 Part A";

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const RESERVED = squash(FORM16_PART_A_CATEGORY);

/** Whether a document category is the reserved Form 16 Part A label (any case or spacing). */
export function isForm16PartACategory(category: string | null | undefined): boolean {
  return !!category && squash(category).startsWith(RESERVED);
}

type LinkReader = Pick<PrismaClient, "form16"> | Prisma.TransactionClient;

/** Pure rule: which of `docs` stay hidden from their employee, given the Form 16s that link them. */
export function hiddenPartADocuments(docs: { id: string; category: string | null }[], links: { partADocumentId: string | null; status: Form16Status }[]): Set<string> {
  const byDoc = new Map<string, Form16Status[]>();
  for (const link of links) {
    if (!link.partADocumentId) continue;
    byDoc.set(link.partADocumentId, [...(byDoc.get(link.partADocumentId) ?? []), link.status]);
  }
  const hidden = new Set<string>();
  for (const doc of docs) {
    const statuses = byDoc.get(doc.id);
    if (statuses ? statuses.some((s) => s !== "RELEASED") : isForm16PartACategory(doc.category)) hidden.add(doc.id);
  }
  return hidden;
}

/** Ids among `docs` the owning employee must not see yet (one query on Form16.partADocumentId). */
export async function hiddenFromEmployee(client: LinkReader, docs: { id: string; category: string | null }[]): Promise<Set<string>> {
  if (!docs.length) return new Set();
  // Not narrowed by company on purpose: any Form 16 that points at the document counts, so the check can only hide more.
  const links = await client.form16.findMany({ where: { partADocumentId: { in: docs.map((d) => d.id) } }, select: { partADocumentId: true, status: true } });
  return hiddenPartADocuments(docs, links);
}
