import { registerJob } from "../scheduler";
import { ensureLeaveBalance, leaveTypeTerms, recomputeCarryForward, syncedEntitled } from "../leave";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Leave year end, for one company on its own calendar date.
 *
 *  - Carry-forward types: every employee (not exited) with a balance last
 *    year gets this year's row, opened with last year's unused days carried
 *    forward (capped by the type), exactly as a first application would.
 *  - MONTHLY accrual types: last year's rows are brought up to the full
 *    year's accrual before carrying forward, and this year's rows to the
 *    months completed so far.
 *
 * Idempotent: an existing row is only refreshed (never opened twice), and
 * carried-forward days are re-derived from last year's row, not added.
 * Balances that change later re-derive the carry-forward themselves
 * (recomputeCarryForward in src/lib/leave.ts).
 */
export default registerJob({
  name: "leave-year-end",
  label: "Leave year end and carry-forward",
  perCompany: true,
  timeoutMinutes: 60,
  async run({ db, companyId, now }) {
    const company = await db.company.findUnique({ where: { id: companyId! }, select: { timezone: true } });
    const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
    const today = dateOnlyInTimeZone(now, zone);
    const year = today.getUTCFullYear();
    const types = await db.leaveType.findMany({ where: { companyId: companyId!, OR: [{ isCarryForward: true }, { accrualMode: "MONTHLY" }] } });
    let opened = 0, refreshed = 0, conflicts = 0;
    for (const type of types) {
      const terms = leaveTypeTerms(type);
      const prior = await db.leaveBalance.findMany({
        where: { leaveTypeId: type.id, year: year - 1, employee: { companyId: companyId!, status: { not: "EXITED" } } },
        include: { employee: { select: { dateOfJoining: true } } },
      });
      const current = new Set((await db.leaveBalance.findMany({ where: { leaveTypeId: type.id, year, employee: { companyId: companyId! } }, select: { employeeId: true } })).map((b) => b.employeeId));
      const pairs = new Set<string>();
      // Rows to open (carry-forward) or to refresh (monthly accrual).
      for (const row of prior) if (type.isCarryForward || terms.accrualMode === "MONTHLY") pairs.add(row.employeeId);
      if (terms.accrualMode === "MONTHLY") for (const id of current) pairs.add(id);
      for (const employeeId of pairs) {
        const priorRow = prior.find((row) => row.employeeId === employeeId);
        const attempt = () => db.$transaction(async (tx) => {
          let changed = false;
          if (priorRow) {
            const full = syncedEntitled(terms, priorRow.year, priorRow.employee.dateOfJoining, Number(priorRow.entitled), today);
            if (full !== Number(priorRow.entitled)) {
              await tx.leaveBalance.update({ where: { id: priorRow.id }, data: { entitled: full } });
              changed = true;
            }
          }
          const had = current.has(employeeId);
          if (had || type.isCarryForward) {
            const before = had ? await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: type.id, year } } }) : null;
            const row = await ensureLeaveBalance(tx, employeeId, type, year, today);
            if (!before) opened++;
            else if (Number(before.entitled) !== Number(row.entitled)) changed = true;
          }
          if (priorRow && type.isCarryForward) {
            const cfBefore = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: type.id, year } }, select: { carriedForward: true } });
            await recomputeCarryForward(tx, employeeId, type.id, year - 1, today);
            const cfAfter = await tx.leaveBalance.findUnique({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId: type.id, year } }, select: { carriedForward: true } });
            if (had && Number(cfBefore?.carriedForward) !== Number(cfAfter?.carriedForward)) changed = true;
          }
          if (changed) refreshed++;
        });
        try {
          await attempt();
        } catch (error) {
          // An application opened the same row meanwhile: run again on the existing row.
          if ((error as { code?: string }).code !== "P2002" && (error as { code?: string }).code !== "P2034") throw error;
          conflicts++;
          current.add(employeeId);
          await attempt();
        }
      }
    }
    return { year, types: types.length, opened, refreshed, conflicts };
  },
});
