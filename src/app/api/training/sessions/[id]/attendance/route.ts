import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { managedPlantIds, recordResult } from "@/lib/training";
import { access, inScope, resultFields, serializeAssignment, trainingClock } from "../../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({
  certifiedOn: dateOnlySchema.optional(),
  results: z.array(z.object({ assignmentId: z.string().trim().min(1).max(64), ...resultFields })).min(1).max(500),
});

/**
 * Record attendance and results for a session's roster in one transaction:
 * every row is applied or none. Passing issues certificates dated
 * `certifiedOn` (default: today).
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { scope, employees } = await access(session, "training.manage", "PLANT");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the attendance sheet"));
  const d = parsed.data;
  const ts = await db.trainingSession.findFirst({ where: { id, companyId: session.companyId } });
  if (!ts) return jsonError("Training session not found", 404);
  if (ts.status === "CANCELLED") return jsonError("This session was cancelled", 409);
  if (ts.startsAt > new Date()) return jsonError("This session has not started yet", 409);
  const plants = await managedPlantIds(session, scope);
  if (plants && (!ts.locationId || !plants.includes(ts.locationId))) return jsonError("This session is at a plant you do not manage", 403);
  if (new Set(d.results.map((r) => r.assignmentId)).size !== d.results.length) return jsonError("Each attendee may appear once");
  const { today } = await trainingClock(session.companyId);
  const certifiedOn = d.certifiedOn ? parseDateOnly(d.certifiedOn)! : today;

  const rows = await db.trainingAssignment.findMany({ where: { id: { in: d.results.map((r) => r.assignmentId) } }, select: { id: true, employeeId: true } });
  for (const r of rows) if (!(await inScope(r.employeeId, employees))) return jsonError("Training assignment not found", 404);
  if (rows.length !== d.results.length) return jsonError("Training assignment not found", 404);

  const results = await db.$transaction(async (tx) => {
    const out = [];
    for (const r of d.results) {
      const { assignment, certificate } = await recordResult(tx, session, r.assignmentId, { ...r, certifiedOn }, today, id);
      out.push({ assignment: serializeAssignment(assignment), certificateId: certificate?.id ?? null, certificateNo: certificate?.certificateNo ?? null });
    }
    return out;
  }, { timeout: 60_000 });
  return Response.json({ results });
});
