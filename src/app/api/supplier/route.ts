import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { monthEnd, monthStart } from "@/lib/utils";
import { monthSchema } from "@/lib/validation";
import { requirePortalContractor } from "@/lib/contractor-compliance";

/**
 * Labour provider portal — the provider's own view, nothing else.
 *
 * A `CONTRACTOR` login is bound to exactly one `Contractor` row (see
 * `Contractor.userId`), so every query here is scoped by that provider id, never
 * by a client-supplied one. The response carries the roster, per-worker
 * attendance for the month and the provider's own supplier invoice.
 *
 * Deliberately excluded: employee salary, gross/net pay, deductions, other
 * providers, other companies. A provider must not learn what the plant pays its
 * own staff.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["CONTRACTOR"]);
  await requireModule(session.companyId);
  // contractors.portal OWN, and the provider id only ever from the session.
  const contractorId = await requirePortalContractor(session);
  const url = new URL(req.url);
  const requested = url.searchParams.get("month") ?? "";
  const month = monthSchema.safeParse(requested).success ? requested : new Date().toISOString().slice(0, 7);

  const contractor = await db.contractor.findFirstOrThrow({
    where: { id: contractorId, companyId: session.companyId },
    select: { id: true, name: true, contactPerson: true, phone: true, licenseNo: true, isActive: true, createdAt: true, company: { select: { name: true, currency: true, timezone: true } } },
  });

  const start = monthStart(month);
  const end = monthEnd(month);
  const [roster, invoices] = await Promise.all([
    db.contractorWorker.findMany({
      where: {
        contractorId,
        isActive: true,
        // Same register the company sees: workers assigned for this month.
        // (Undated rows are not an assignment and are not billed.)
        date: { gte: start, lte: end },
      },
      orderBy: [{ name: "asc" }],
      select: {
        id: true,
        name: true,
        badgeNo: true,
        trade: true,
        isActive: true,
        date: true,
        employee: {
          select: {
            id: true,
            employeeCode: true,
            status: true,
            dateOfJoining: true,
            dateOfLeaving: true,
            department: { select: { name: true } },
            attendance: {
              where: { date: { gte: start, lte: end } },
              orderBy: { date: "asc" },
              select: { date: true, status: true, checkInAt: true, checkOutAt: true, workedMinutes: true, otMinutes: true },
            },
          },
        },
      },
    }),
    db.supplierInvoice.findMany({
      where: { contractorId, companyId: session.companyId },
      orderBy: { createdAt: "desc" },
      take: 12,
      select: { id: true, number: true, month: true, date: true, taxable: true, gst: true, other: true, total: true, status: true, paidAt: true, paymentRef: true },
    }),
  ]);

  const workers = roster.map((w) => {
    const records = w.employee?.attendance ?? [];
    return {
      id: w.id,
      name: w.name,
      code: w.employee?.employeeCode ?? null,
      badgeNo: w.badgeNo,
      trade: w.trade,
      department: w.employee?.department?.name ?? null,
      status: w.employee?.status ?? "ROSTER_ONLY",
      workedDays: records.filter((r) => r.workedMinutes > 0).length,
      absentDays: records.filter((r) => r.status === "ABSENT").length,
      leaveDays: records.filter((r) => r.status === "ON_LEAVE").length,
      otMinutes: records.reduce((sum, r) => sum + r.otMinutes, 0),
      days: records.map((r) => ({
        date: r.date.toISOString().slice(0, 10),
        status: r.status,
        inAt: r.checkInAt?.toISOString() ?? null,
        outAt: r.checkOutAt?.toISOString() ?? null,
        workedMinutes: r.workedMinutes,
        otMinutes: r.otMinutes,
      })),
    };
  });

  return Response.json({
    month,
    contractor: {
      id: contractor.id,
      name: contractor.name,
      contactPerson: contractor.contactPerson,
      phone: contractor.phone,
      licenseNo: contractor.licenseNo,
      isActive: contractor.isActive,
      company: contractor.company.name,
      currency: contractor.company.currency,
      timezone: contractor.company.timezone,
    },
    workers,
    summary: {
      workers: workers.length,
      workedDays: workers.reduce((n, w) => n + w.workedDays, 0),
      absentDays: workers.reduce((n, w) => n + w.absentDays, 0),
      otMinutes: workers.reduce((n, w) => n + w.otMinutes, 0),
    },
    invoices: invoices.map((i) => ({ ...i, total: i.total.toString(), taxable: i.taxable.toString(), gst: i.gst.toString(), other: i.other.toString() })),
  });
});
