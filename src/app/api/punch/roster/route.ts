import { db } from "@/lib/db";
import { handle } from "@/lib/api";
import { authenticateDevice, KIOSK_ROSTER_LIMIT } from "@/lib/kiosk";
import { logInfo } from "@/lib/logger";

/**
 * Descriptor roster for the office device's local matcher.
 *
 * The kiosk compares the camera frame in the browser, so it needs the enrolled
 * descriptors. They are served only to an authenticated device key, are
 * useless without the deployed model, and are never exposed through an
 * employee- or HR-session endpoint. The server recomputes every match at punch
 * time, so this payload is a convenience, not a trust anchor.
 *
 * The list is bounded at KIOSK_ROSTER_LIMIT. When more faces are enrolled the
 * response carries `truncated: true` (and an `X-Roster-Truncated` header) and
 * the server logs it, so a cut roster is never silent.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const templates = await db.faceTemplate.findMany({
    where: {
      companyId: device.companyId,
      status: "ACTIVE",
      employee: { status: { in: ["ACTIVE", "ON_LEAVE"] } },
    },
    select: {
      employeeId: true,
      templateId: true,
      vector: true,
      employee: { select: { employeeCode: true, firstName: true, lastName: true } },
    },
    // Stable order so the same faces are served on every refresh.
    orderBy: [{ employeeId: "asc" }, { templateId: "asc" }],
    // One extra row tells us the roster was cut, without an unbounded read.
    take: KIOSK_ROSTER_LIMIT + 1,
  });
  const truncated = templates.length > KIOSK_ROSTER_LIMIT;
  const served = truncated ? templates.slice(0, KIOSK_ROSTER_LIMIT) : templates;
  if (truncated) logInfo("kiosk", "Kiosk roster truncated", { deviceId: device.id, companyId: device.companyId, limit: KIOSK_ROSTER_LIMIT });
  await db.punchDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
  return Response.json(
    {
      version: served.length,
      truncated,
      limit: KIOSK_ROSTER_LIMIT,
      rows: served.map((t) => ({
        employeeId: t.employeeId,
        templateId: t.templateId,
        code: t.employee.employeeCode,
        name: `${t.employee.firstName} ${t.employee.lastName}`,
        vector: t.vector,
      })),
    },
    { headers: { "Cache-Control": "private, no-store", ...(truncated ? { "X-Roster-Truncated": "1" } : {}) } },
  );
});
