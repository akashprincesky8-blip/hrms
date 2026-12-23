import { z } from "zod";
import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import {
  deviceScopeWhere,
  FUTURE_TOLERANCE_MS,
  ingestMachinePunches,
  MACHINE_TYPES,
  MAX_CSV_LENGTH,
  MAX_PUNCHES_PER_BATCH,
  parsePunchCsv,
  summarisePunchResults,
  type PunchResult,
} from "@/lib/punch-log";

/**
 * CSV import of a machine's punch export (HR/Admin). Columns: employee code,
 * date-time, optional direction (IN/OUT). Times without an offset are company
 * local time. Rows go through exactly the same pipeline as a machine push, so
 * re-importing the same file stores nothing twice. See docs/DEVICES.md.
 */
const MAX_ROWS = 20_000;
const schema = z.object({
  deviceId: z.string().min(1),
  csv: z.string().min(1).max(MAX_CSV_LENGTH),
  fileName: z.string().trim().max(200).optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "devices.manage", "PLANT");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Choose a device and a CSV file (at most 2 MB)");
  const device = await db.punchDevice.findFirst({ where: { AND: [await deviceScopeWhere(session, scope)], id: parsed.data.deviceId } });
  if (!device) throw new ApiError(404, "Device not found");
  if (!(MACHINE_TYPES as readonly string[]).includes(device.deviceType)) {
    throw new ApiError(400, "CSV import is for attendance machines. Change the device type first.");
  }
  const settings = await getCompanySettings(session.companyId);
  const { rows, errors } = parsePunchCsv(parsed.data.csv, settings.timezone);
  if (rows.length > MAX_ROWS) return jsonError(`A file may hold at most ${MAX_ROWS} punches; split it by date`);
  if (!rows.length) return jsonError(errors.length ? `No valid rows. Line ${errors[0].line}: ${errors[0].error}` : "The file has no punches");

  const now = new Date();
  const future = rows.filter((r) => r.punchedAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS);
  for (const r of future) errors.push({ line: r.line, error: "Date-time is in the future" });
  const usable = rows.filter((r) => !future.includes(r));
  const importBatch = `imp_${now.toISOString().slice(0, 10).replaceAll("-", "")}_${randomBytes(5).toString("hex")}`;

  const results: (PunchResult & { line: number })[] = [];
  for (let i = 0; i < usable.length; i += MAX_PUNCHES_PER_BATCH) {
    const chunk = usable.slice(i, i + MAX_PUNCHES_PER_BATCH);
    const out = await ingestMachinePunches({ device, punches: chunk, importBatch, now, markAlive: false });
    results.push(...out.map((r) => ({ ...r, line: chunk[r.index].line })));
  }
  const summary = { ...summarisePunchResults(results), invalid: errors.length, lines: rows.length + errors.length - future.length };
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "DEVICE_PUNCHES_IMPORTED", entity: "PunchDevice", entityId: device.id,
    meta: { importBatch, fileName: parsed.data.fileName ?? null, ...summary },
  });
  return Response.json({
    importBatch,
    summary,
    errors: errors.sort((a, b) => a.line - b.line).slice(0, 200),
    // Only rows that need attention; processed rows are in the punch log.
    results: results.filter((r) => r.status !== "PROCESSED" || r.resent).slice(0, 500),
  });
});
