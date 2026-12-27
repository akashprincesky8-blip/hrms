import { z } from "zod";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { monthSchema } from "@/lib/validation";
import { monthStart } from "@/lib/utils";
import { policyTerms } from "@/lib/compensation";
import { requirePermission } from "@/lib/permissions";
import { allOf, approverEmployeeWhere } from "@/lib/plant-scope";
import { isComplianceReviewer } from "@/lib/compliance-reviewers";
const change = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("propose"),
    code: z.string().trim().min(1),
    start: monthSchema,
    end: monthSchema,
    terms: policyTerms,
  }),
  z.object({
    action: z.literal("review"),
    id: z.string().min(1),
    approve: z.boolean(),
    note: z.string().trim().min(3).max(500),
  }),
]);
/** Labels of the schedule fields, for validation messages people can act on. */
const TERM_LABELS: Record<string, string> = {
  state: "State", category: "Category", source: "Notification reference", eligibility: "Eligibility",
  minimum: "Minimum monthly basic", pfWageCeiling: "PF ceiling", pfEmployeeRate: "Employee PF (%)", pfEmployerRate: "Employer PF (%)",
  esiGrossCeiling: "ESI ceiling", esiEmployeeRate: "Employee ESI (%)", esiEmployerRate: "Employer ESI (%)", ptAnnualSlabs: "Professional tax slabs",
  insurance: "Insurance", mediclaim: "Mediclaim", transport: "Transport", food: "Food", gratuityProvision: "Gratuity provision",
  welfareEmployee: "Employee welfare fund", welfareEmployer: "Employer welfare fund", start: "From month", end: "To month", code: "Employee code", note: "Verification details",
};
function friendlyIssue(issue: z.core.$ZodIssue) {
  const field = [...issue.path].reverse().find((p) => typeof p === "string" && TERM_LABELS[p]) as string | undefined;
  const label = field ? TERM_LABELS[field] : "This value";
  if (issue.code === "too_big") return `${label} must be ${issue.maximum} or less`;
  if (issue.code === "too_small") return issue.origin === "string" ? `${label} is required` : `${label} must be ${issue.inclusive ? "at least" : "more than"} ${issue.minimum}`;
  if (issue.code === "invalid_type") return `${label} is required`;
  return `${label}: ${issue.message}`;
}
/**
 * Compensation schedules hold pay terms: listing needs employees.pay.view and
 * proposing compensation.manage (defaults ADMIN and HR). A user limited to
 * some plants sees and acts on employees of those plants only.
 */
export const GET = handle(async () => {
  const session = await requireAuth(["HR", "ADMIN"]);
  const { sub, role, companyId } = session;
  await requirePermission(session, "employees.pay.view");
  const rows = await db.compensationPolicy.findMany({
    where: { employee: allOf({ companyId }, await approverEmployeeWhere(session)) },
    orderBy: { createdAt: "desc" },
    include: {
      employee: {
        select: { employeeCode: true, firstName: true, lastName: true },
      },
    },
  });
  return Response.json({
    rows,
    sub,
    employeeId: session.employeeId ?? null,
    canReview: role === "ADMIN" && (await isComplianceReviewer(companyId, sub)),
    isAdmin: role === "ADMIN",
  });
});
export const POST = handle(async (req) => {
  const session = await requireAuth(["HR", "ADMIN"]);
  const { sub, role, employeeId, companyId } = session;
  const plantWhere = await approverEmployeeWhere(session);
  const parsed = change.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return jsonError(friendlyIssue(parsed.error.issues[0]));
  const d = parsed.data;
  if (d.action === "propose") await requirePermission(session, "compensation.manage");
  if (d.action === "review" && (role !== "ADMIN" || !(await isComplianceReviewer(companyId, sub)))) {
    await writeAudit({
      companyId,
      userId: sub,
      action: "COMPLIANCE_REVIEW_DENIED",
      entity: "CompensationPolicy",
      entityId: d.id,
    });
    return jsonError("Designated compliance reviewer required: an administrator chooses the reviewers in Settings → Permissions", 403);
  }
  await db.$transaction(
    async (tx) => {
      let id: string;
      if (d.action === "propose") {
        const date = monthStart(d.start),
          expires = monthStart(d.end);
        if (
          date > expires ||
          expires.getTime() - date.getTime() > 366 * 86400000
        )
          throw new ApiError(400, "Select a valid period up to one year");
        const employee = await tx.employee.findFirst({
          where: allOf({
            companyId,
            employeeCode: d.code,
            company: { country: "IN" },
          }, plantWhere),
        });
        if (!employee)
          throw new ApiError(404, "Select an employee of an Indian entity");
        id = (
          await tx.compensationPolicy.create({
            data: {
              employeeId: employee.id,
              date,
              expires,
              terms: d.terms,
              proposedBy: sub,
            },
          })
        ).id;
      } else {
        id = d.id;
        const row = await tx.compensationPolicy.findFirst({
          where: { id, status: "PENDING", employee: allOf({ companyId }, plantWhere) },
        });
        if (!row) throw new ApiError(409, "This proposal is no longer pending");
        if (row.proposedBy === sub) throw new ApiError(409, "You proposed this schedule: another compliance reviewer decides it");
        if (employeeId && row.employeeId === employeeId) throw new ApiError(409, "This is your own schedule: another compliance reviewer decides it");
        // A new approved schedule supersedes an earlier version from its first month.
        // Payroll never falls back to an older version after the latest one expires.
        await tx.compensationPolicy.update({
          where: { id },
          data: {
            reviewedAt: new Date(),
            reviewedBy: sub,
            note: d.note,
            status: d.approve ? "APPROVED" : "REJECTED",
          },
        });
      }
      await writeAudit(
        {
          companyId,
          userId: sub,
          entity: "CompensationPolicy",
          entityId: id,
          action:
            d.action === "propose"
              ? "COMPENSATION_PROPOSED"
              : d.approve
                ? "COMPENSATION_APPROVED"
                : "COMPENSATION_REJECTED",
        },
        tx,
      );
    },
    { isolationLevel: "Serializable" },
  );
  return Response.json({ ok: true });
});
