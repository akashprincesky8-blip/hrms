import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { cancelAssignment, recordResult, reopenForRetraining, scheduleAssignment } from "@/lib/training";
import { access, inScope, resultFields, serializeAssignment, trainingClock } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("schedule"), sessionId: z.string().trim().min(1).max(64).nullable() }),
  z.object({ action: z.literal("result"), certifiedOn: dateOnlySchema.optional(), ...resultFields }),
  z.object({ action: z.literal("retrain"), dueDate: dateOnlySchema.nullable().optional() }),
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(2).max(500) }),
]);

/**
 * HR actions on one assignment (training.manage, employee in scope):
 *   schedule  book or clear a session seat (open assignments)
 *   result    attendance and PASSED/FAILED; passing issues the certificate
 *   retrain   re-open a completed assignment whose certificate is due or expired
 *   cancel    close an open assignment
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { employees } = await access(session, "training.manage", "PLANT");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the training action"));
  const d = parsed.data;
  const row = await db.trainingAssignment.findFirst({ where: { id, program: { companyId: session.companyId } }, select: { employeeId: true } });
  if (!row || !(await inScope(row.employeeId, employees))) return jsonError("Training assignment not found", 404);
  const { today, leadDays } = await trainingClock(session.companyId);

  const out = await db.$transaction(async (tx) => {
    switch (d.action) {
      case "schedule": return { assignment: await scheduleAssignment(tx, session, id, d.sessionId), certificate: null };
      case "result": {
        const { action: _action, certifiedOn, ...input } = d;
        void _action;
        return recordResult(tx, session, id, { ...input, certifiedOn: certifiedOn ? parseDateOnly(certifiedOn) : null }, today);
      }
      case "retrain": return { assignment: await reopenForRetraining(tx, session, id, { on: today, leadDays, dueDate: d.dueDate ? parseDateOnly(d.dueDate) : null }), certificate: null };
      case "cancel": return { assignment: await cancelAssignment(tx, session, id, d.reason), certificate: null };
    }
  });
  return Response.json({ assignment: serializeAssignment(out.assignment), certificate: out.certificate ? { id: out.certificate.id, certificateNo: out.certificate.certificateNo, expiresOn: out.certificate.expiresOn } : null });
});
