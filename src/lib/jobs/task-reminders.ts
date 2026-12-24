import { registerJob } from "../scheduler";
import { writeAudit } from "../audit";

/**
 * HR task reminders for one company: the same work as POST
 * /api/tasks/reminders (kept for old cron set-ups; it now just runs this job),
 * narrowed to ctx.companyId. A reminder is claimed by clearing
 * `reminderAt`, so neither path can send it twice.
 */
export default registerJob({
  name: "task-reminders",
  label: "HR task reminders",
  perCompany: true,
  timeoutMinutes: 15,
  async run({ db, companyId, now }) {
    const due = await db.hRTask.findMany({
      where: { companyId: companyId!, status: { in: ["OPEN", "SUBMITTED"] }, reminderAt: { lte: now } },
      select: { id: true, companyId: true, assignedTo: true, createdBy: true },
      take: 500,
    });
    let sent = 0;
    for (const task of due) {
      await db.$transaction(async (tx) => {
        const claimed = await tx.hRTask.updateMany({ where: { id: task.id, companyId: task.companyId, reminderAt: { lte: now } }, data: { reminderAt: null } });
        if (!claimed.count) return;
        await tx.notification.create({ data: { userId: task.assignedTo, title: "Internal task reminder", link: "/tasks", type: "TASK" } });
        await writeAudit({ companyId: task.companyId, userId: task.createdBy, action: "TASK_REMINDER_SENT", entity: "HRTask", entityId: task.id }, tx);
        sent++;
      });
    }
    return { due: due.length, sent };
  },
});
