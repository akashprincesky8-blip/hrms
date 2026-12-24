import { db } from "@/lib/db";
import { handle } from "@/lib/api";
import { authenticateKiosk, KIOSK_ROSTER_LIMIT } from "@/lib/kiosk";
import { logInfo } from "@/lib/logger";

/**
 * Who is enrolled for face punches on this office device: names and codes
 * only. Stored face templates are never sent to any client; the kiosk posts
 * the descriptor it captured and the server matches it (POST /api/punch
 * identify). A copied device key therefore yields no face data to replay.
 *
 * The list is bounded at KIOSK_ROSTER_LIMIT. When more faces are enrolled the
 * response carries `truncated: true` (and an `X-Roster-Truncated` header) and
 * the server logs it, so a cut roster is never silent.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateKiosk(req);
  const templates = await db.faceTemplate.findMany({
    where: {
      companyId: device.companyId,
      status: "ACTIVE",
      employee: { status: { in: ["ACTIVE", "ON_LEAVE"] } },
    },
    select: {
      employeeId: true,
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
        code: t.employee.employeeCode,
        name: `${t.employee.firstName} ${t.employee.lastName}`,
      })),
    },
    { headers: { "Cache-Control": "private, no-store", ...(truncated ? { "X-Roster-Truncated": "1" } : {}) } },
  );
});
