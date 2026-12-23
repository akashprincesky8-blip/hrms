/**
 * Shared by the letter routes (not a route file).
 *
 * Who sees which issued letter:
 *   - everyone: letters addressed to their own employee record;
 *   - `letters.manage`: every other letter of the company whose employee is
 *     at one of their plants (or that has no employee, e.g. an offer to a
 *     candidate), EXCEPT disciplinary letters;
 *   - `disciplinary.view`: disciplinary letters of employees in that scope.
 */
import type { Prisma } from "@prisma/client";
import { permissionScope } from "@/lib/permissions";
import { plantEmployeeFilter, scopedEmployeeWhere } from "@/lib/plant-scope";
import { DISCIPLINARY_ENTITY, type Viewer } from "@/lib/disciplinary";

export async function visibleLettersWhere(session: Viewer): Promise<Prisma.IssuedLetterWhereInput> {
  const or: Prisma.IssuedLetterWhereInput[] = [];
  if (session.employeeId) or.push({ employeeId: session.employeeId });
  if ((await permissionScope(session, "letters.manage")) !== "NONE") {
    const plant = await plantEmployeeFilter(session);
    or.push({
      AND: [
        { OR: [{ entityType: null }, { entityType: { not: DISCIPLINARY_ENTITY } }] },
        Object.keys(plant).length ? { OR: [{ employeeId: null }, { employee: { is: plant } }] } : {},
      ],
    });
  }
  const viewScope = await permissionScope(session, "disciplinary.view");
  if (viewScope !== "NONE") or.push({ entityType: DISCIPLINARY_ENTITY, employee: { is: await scopedEmployeeWhere(session, viewScope) } });
  return { companyId: session.companyId, OR: or.length ? or : [{ id: { in: [] } }] };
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
