import { registerJob } from "../scheduler";
import { writeAudit } from "../audit";
import { expireCompOffCredits } from "../leave";
import { notifyEmployee } from "../notify";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Comp-off expiry, for one company on its own calendar date.
 *
 * Each comp-off credit (CompOffCredit, written when an hour extension is
 * approved as comp-off) may be taken until its `expiresOn` date: earned date
 * plus the company's compOffExpiryDays (overtime policy, default 90). From
 * the next day its unused days lapse: `expiredDays` is set, the days leave
 * the earning year's balance (carry-forward refreshed), an audit row is
 * written and the employee is told. Days reserved by pending comp-off
 * applications are kept until those are decided. Credits without an expiry
 * date, and comp-off balances credited before credits were tracked, never
 * lapse.
 *
 * Idempotent: lapsed days are recorded on the credit, so a second run finds
 * nothing left to lapse.
 */
export default registerJob({
  name: "comp-off-expiry",
  label: "Comp-off expiry",
  perCompany: true,
  timeoutMinutes: 30,
  async run({ db, companyId, now }) {
    const company = await db.company.findUnique({ where: { id: companyId! }, select: { timezone: true } });
    const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
    const today = dateOnlyInTimeZone(now, zone);
    const due = await db.$queryRaw<{ employeeId: string; leaveTypeId: string }[]>`
      SELECT DISTINCT "employeeId", "leaveTypeId" FROM "CompOffCredit"
      WHERE "companyId" = ${companyId!} AND "expiresOn" IS NOT NULL AND "expiresOn" < ${today}
        AND days - "usedDays" - "expiredDays" > 0`;
    let lapsedDays = 0, credits = 0, employees = 0;
    for (const pair of due) {
      const result = await db.$transaction(async (tx) => {
        const lapsed = await expireCompOffCredits(tx, pair.employeeId, pair.leaveTypeId, today);
        if (!lapsed.days) return lapsed;
        await writeAudit({
          companyId: companyId!, action: "COMP_OFF_EXPIRED", entity: "CompOffCredit", entityId: pair.employeeId,
          meta: { employeeId: pair.employeeId, leaveTypeId: pair.leaveTypeId, days: lapsed.days, credits: lapsed.credits, on: today.toISOString().slice(0, 10) },
        }, tx);
        await notifyEmployee(tx, companyId!, pair.employeeId, {
          title: `${lapsed.days} comp-off ${lapsed.days === 1 ? "day" : "days"} expired`,
          body: "Unused compensatory off lapses after the period set in the overtime policy.",
          link: "/leave", type: "LEAVE",
        });
        return lapsed;
      });
      if (result.days) {
        lapsedDays = Math.round((lapsedDays + result.days) * 100) / 100;
        credits += result.credits;
        employees++;
      }
    }
    return { due: due.length, employees, credits, lapsedDays };
  },
});
