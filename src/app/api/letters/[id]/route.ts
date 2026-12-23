import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { approvalPeople } from "@/lib/approvals";
import { DISCIPLINARY_ENTITY } from "@/lib/disciplinary";
import { letterSelect, presentLetter, visibleLettersWhere } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** One issued letter with its full text (404 unless the viewer may see it). */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const row = await db.issuedLetter.findFirst({ where: { AND: [{ id }, await visibleLettersWhere(session)] }, select: letterSelect });
  if (!row) return jsonError("Letter not found", 404);
  const own = !!session.employeeId && row.employee?.id === session.employeeId;
  const people = own ? {} : await approvalPeople(session.companyId, [row.issuedById]);
  const company = await db.company.findUnique({ where: { id: session.companyId }, select: { name: true } });
  return Response.json({
    letter: presentLetter(row, { withBody: true, issuedBy: own ? undefined : people[row.issuedById]?.name ?? null }),
    company: { name: company?.name ?? "" },
    links: { case: row.entityType === DISCIPLINARY_ENTITY && row.entityId ? `/disciplinary/${row.entityId}` : null },
  });
});
