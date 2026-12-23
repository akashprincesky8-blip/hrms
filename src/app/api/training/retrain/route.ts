import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { reopenForRetraining, retrainCandidates } from "@/lib/training";
import { access, trainingClock } from "../_lib";

const schema = z.object({ programId: z.string().trim().min(1).max(64).optional() });

/**
 * "Retrain due": re-open every completed assignment in the caller's scope
 * whose current certificate is within the certificate lead time (alert
 * policy) or expired. Each is re-opened in its own transaction.
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const { employees } = await access(session, "training.manage", "PLANT");
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the programme"));
  const { today, leadDays } = await trainingClock(session.companyId);
  const ids = await retrainCandidates(db, session.companyId, employees, today, leadDays, parsed.data.programId);
  let reopened = 0;
  const skipped: { assignmentId: string; error: string }[] = [];
  for (const id of ids) {
    try {
      await db.$transaction((tx) => reopenForRetraining(tx, session, id, { on: today, leadDays }));
      reopened++;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      skipped.push({ assignmentId: id, error: error.message });
    }
  }
  return Response.json({ reopened, skipped, leadDays });
});
