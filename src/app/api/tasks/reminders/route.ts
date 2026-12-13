import {db} from '@/lib/db';
import {handle,jsonError} from '@/lib/api';
import {writeAudit} from '@/lib/audit';
import {createHash,timingSafeEqual} from 'node:crypto';

/** Constant-time comparison (hash first so differing lengths leak nothing). */
function sameSecret(a: string, b: string) {
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Scheduled entry point (protect with a long random CRON_SECRET as a bearer
 * token). Only counts are returned; instructions and identities stay in the
 * application. Reminder timestamps are cleared so a repeated run cannot notify
 * the same reminder twice.
 */
export const POST = handle(async (req) => {
  const secret = process.env.CRON_SECRET ?? '';
  const given = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  if (secret.length < 24 || given.length < 24 || !sameSecret(given, secret)) return jsonError('Unauthorized', 401);
  const now = new Date();
  const due = await db.hRTask.findMany({
    where: { status: { in: ['OPEN', 'SUBMITTED'] }, reminderAt: { lte: now } },
    select: { id: true, companyId: true, assignedTo: true, createdBy: true },
    take: 500,
  });
  let sent = 0;
  for (const task of due) {
    await db.$transaction(async (tx) => {
      const claimed = await tx.hRTask.updateMany({ where: { id: task.id, reminderAt: { lte: now } }, data: { reminderAt: null } });
      if (!claimed.count) return;
      await tx.notification.create({ data: { userId: task.assignedTo, title: 'Internal task reminder', link: '/tasks', type: 'TASK' } });
      await writeAudit({ companyId: task.companyId, userId: task.createdBy, action: 'TASK_REMINDER_SENT', entity: 'HRTask', entityId: task.id }, tx);
      sent++;
    });
  }
  return Response.json({ sent });
});
