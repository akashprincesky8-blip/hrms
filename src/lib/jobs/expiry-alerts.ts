import { registerJob } from "../scheduler";
import { sendExpiryAlerts } from "../expiry-alerts";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Document / certificate / skill / licence expiry alerts for one company, on
 * the company's own calendar date (src/lib/expiry-alerts.ts). Idempotent:
 * each item is alerted once per window, under a per-company advisory lock.
 */
export default registerJob({
  name: "expiry-alerts",
  label: "Expiry alerts",
  perCompany: true,
  timeoutMinutes: 30,
  async run({ db, companyId, now }) {
    const company = await db.company.findUnique({ where: { id: companyId! }, select: { timezone: true } });
    const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
    const result = await sendExpiryAlerts(db, companyId!, dateOnlyInTimeZone(now, zone));
    return { items: result.items, alerted: result.alerted, notifications: result.notifications };
  },
});
