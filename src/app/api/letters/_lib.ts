/**
 * Shared by the letter routes (not a route file).
 *
 * Who sees which issued letter:
 *   - everyone: letters addressed to their own employee record;
 *   - `letters.manage`: every other letter of the company whose employee is
 *     at one of their plants (or that has no employee), EXCEPT disciplinary
 *     letters and offer letters;
 *   - offer letters (entityType "Offer", issued to a candidate): `letters.manage`
 *     holders who may also see that offer (recruitment offerWhere: offer
 *     viewers, within their plants);
 *   - `disciplinary.view`: disciplinary letters of employees in that scope.
 *
 * Bodies of OFFER and INCREMENT letters carry pay: `letterBodyVisible` keeps
 * them from viewers without recruitment.manage / employees.pay.view (the
 * letter's own employee always reads their letter).
 */
import type { Prisma } from "@prisma/client";
import { permissionScope } from "@/lib/permissions";
import { plantEmployeeFilter, scopedEmployeeWhere } from "@/lib/plant-scope";
import { DISCIPLINARY_ENTITY, type Viewer } from "@/lib/disciplinary";
import { OFFER_ENTITY, offerWhere, recruitViewer } from "@/lib/recruitment";
import { db } from "@/lib/db";

export async function visibleLettersWhere(session: Viewer): Promise<Prisma.IssuedLetterWhereInput> {
  const or: Prisma.IssuedLetterWhereInput[] = [];
  if (session.employeeId) or.push({ employeeId: session.employeeId });
  if ((await permissionScope(session, "letters.manage")) !== "NONE") {
    const plant = await plantEmployeeFilter(session);
    or.push({
      AND: [
        { OR: [{ entityType: null }, { entityType: { notIn: [DISCIPLINARY_ENTITY, OFFER_ENTITY] } }] },
        Object.keys(plant).length ? { OR: [{ employeeId: null }, { employee: { is: plant } }] } : {},
      ],
    });
    // Offer letters: only for offers this user may see (offer viewers, their plants).
    const viewer = await recruitViewer(session);
    if (viewer.canSeeOffers) {
      const offers = await db.offer.findMany({ where: offerWhere(viewer), select: { id: true }, take: 10000 });
      if (offers.length) or.push({ entityType: OFFER_ENTITY, entityId: { in: offers.map((o) => o.id) } });
    }
  }
  const viewScope = await permissionScope(session, "disciplinary.view");
  if (viewScope !== "NONE") or.push({ entityType: DISCIPLINARY_ENTITY, employee: { is: await scopedEmployeeWhere(session, viewScope) } });
  return { companyId: session.companyId, OR: or.length ? or : [{ id: { in: [] } }] };
}

/** Kinds whose text states pay, and the permission that may read it. */
const PAY_LETTERS: Record<string, "recruitment.manage" | "employees.pay.view"> = { OFFER: "recruitment.manage", INCREMENT: "employees.pay.view" };

/** May the session read this letter's text? Its own employee always may. */
export async function letterBodyVisible(session: Viewer, row: { kind: string; employee: { id: string } | null }): Promise<boolean> {
  if (session.employeeId && row.employee?.id === session.employeeId) return true;
  const needed = PAY_LETTERS[row.kind];
  return !needed || (await permissionScope(session, needed)) !== "NONE";
}

export const letterSelect = {
  id: true, kind: true, refNo: true, subject: true, body: true, issuedOn: true, recipient: true, entityType: true, entityId: true, templateId: true, createdAt: true, issuedById: true,
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, designation: { select: { title: true } }, location: { select: { name: true } } } },
} satisfies Prisma.IssuedLetterSelect;

export type LetterRow = Prisma.IssuedLetterGetPayload<{ select: typeof letterSelect }>;

export function presentLetter(row: LetterRow, options: { withBody: boolean; issuedBy?: string | null }) {
  return {
    id: row.id, kind: row.kind, refNo: row.refNo, subject: row.subject, ...(options.withBody ? { body: row.body } : {}),
    issuedOn: row.issuedOn.toISOString().slice(0, 10), recipient: row.recipient, entityType: row.entityType, entityId: row.entityId,
    employee: row.employee ? { id: row.employee.id, employeeCode: row.employee.employeeCode, name: `${row.employee.firstName} ${row.employee.lastName}`.trim(), designation: row.employee.designation?.title ?? null, plant: row.employee.location?.name ?? null } : null,
    ...(options.issuedBy !== undefined ? { issuedBy: options.issuedBy } : {}),
  };
}
