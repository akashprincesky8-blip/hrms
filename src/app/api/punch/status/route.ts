import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { authenticateDevice } from "@/lib/kiosk";
import { dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";

/**
 * Today's punch state for the enrolled roster, used by the kiosk to decide
 * whether a face belongs to a check-in or a check-out.
 *
 * Only the "has punched" flags are returned — never times, hours or salary —
 * because this screen sits in a public part of the office.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const url = new URL(req.url);
  const dateParam = url.searchParams.get("date");
  const settings = await getCompanySettings(device.companyId);
  const date = dateParam ? parseDateOnly(dateParam) : dateOnlyInTimeZone(new Date(), settings.timezone);
  if (!date) return jsonError("Invalid date");
  const records = await db.attendanceRecord.findMany({
    where: { companyId: device.companyId, date },
    select: { employeeId: true, checkInAt: true, checkOutAt: true },
    take: 2000,
  });
  return Response.json(
    {
      date: date.toISOString().slice(0, 10),
      rows: records.map((r) => ({ employeeId: r.employeeId, checkedIn: !!r.checkInAt, checkedOut: !!r.checkOutAt })),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
});
