/** Shared by the benefit enrolment routes (not a route file). */
import type { PermissionScope, Prisma } from "@prisma/client";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { KIND_LABELS, readDependants } from "@/lib/benefits";

type Session = { companyId: string; role: string; sub: string; employeeId?: string | null };

/** Enrolments the session may see under its `benefits.enrol` scope (always within its company and plants). */
export async function visibleEnrolments(session: Session, scope: PermissionScope): Promise<Prisma.BenefitEnrolmentWhereInput> {
  return { companyId: session.companyId, employee: { AND: [{ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] } };
}

export const enrolmentInclude = {
  plan: { select: { id: true, name: true, kind: true, provider: true, policyNumber: true, deductViaPayroll: true, maxDependants: true } },
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, location: { select: { id: true, name: true } } } },
} satisfies Prisma.BenefitEnrolmentInclude;

type Row = Prisma.BenefitEnrolmentGetPayload<{ include: typeof enrolmentInclude }>;

const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export function serializeEnrolment(row: Row) {
  return {
    id: row.id, status: row.status, startsOn: iso(row.startsOn), endsOn: iso(row.endsOn),
    dependants: readDependants(row.dependantsJson),
    employeeMonthly: Number(row.employeeMonthly), employerMonthly: Number(row.employerMonthly),
    approvalRequestId: row.approvalRequestId, requestedById: row.requestedById, decidedAt: row.decidedAt, createdAt: row.createdAt,
    plan: { ...row.plan, kindLabel: KIND_LABELS[row.plan.kind] },
    employee: row.employee,
  };
}
