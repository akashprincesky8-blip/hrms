import { z } from "zod";
import type { Prisma, PunchLogStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { authenticateDevice } from "@/lib/kiosk";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import {
  deviceScopeWhere,
  FUTURE_TOLERANCE_MS,
  ingestMachinePunches,
  MACHINE_TYPES,
  MAX_PUNCHES_PER_BATCH,
  normalizeEmployeeCode,
  parsePunchTimestamp,
  summarisePunchResults,
  type PunchResult,
} from "@/lib/punch-log";
import { writeAudit } from "@/lib/audit";
import { MAX_JSON_BYTES } from "@/lib/body";
import { readBodyOrNull } from "@/lib/kiosk-guard";

/**
 * Attendance-machine ingest (our own JSON contract, see docs/DEVICES.md).
 *
 * `POST` — the machine (or its bridge) authenticates with its device key in
 * `x-device-key` and sends `{ punches: [{ employeeCode, punchedAt, direction? }] }`.
 * Every row gets a result; a re-sent batch is recognised and not stored again.
 *
 * `GET` — HR/Admin: recent raw punch logs (filters: deviceId, status, code, limit).
 */
const bodySchema = z.object({
  punches: z.array(z.object({
    employeeCode: z.string().trim().min(1).max(40),
    punchedAt: z.string().trim().min(16).max(40),
    direction: z.enum(["IN", "OUT"]).nullable().optional(),
  })).min(1).max(MAX_PUNCHES_PER_BATCH),
});

type RowResult = PunchResult | { index: number; employeeCode: string; punchedAt: string; status: "INVALID"; error: string; id: null; resent: false };

export const POST = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  if (!(MACHINE_TYPES as readonly string[]).includes(device.deviceType)) {
    throw new ApiError(403, "Face kiosks punch through /clock. Set the device type to an attendance machine to push punches.");
  }
  const parsed = bodySchema.safeParse(await readBodyOrNull(req, MAX_JSON_BYTES));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(`Invalid punch batch${issue ? ` at ${issue.path.join(".")}: ${issue.message}` : ""}. Send 1 to ${MAX_PUNCHES_PER_BATCH} punches.`);
  }
  const now = new Date();
  const invalid: RowResult[] = [];
  const valid: { index: number; employeeCode: string; punchedAt: Date; direction: "IN" | "OUT" | null }[] = [];
  parsed.data.punches.forEach((p, index) => {
    const punchedAt = parsePunchTimestamp(p.punchedAt, "UTC", true);
    const reject = (error: string) => invalid.push({ index, employeeCode: normalizeEmployeeCode(p.employeeCode), punchedAt: p.punchedAt, status: "INVALID", error, id: null, resent: false });
    if (!punchedAt) return reject("punchedAt must be ISO 8601 with a UTC offset, e.g. 2026-12-24T09:02:11+05:30");
    if (punchedAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) return reject("punchedAt is in the future; check the machine clock");
    valid.push({ index, employeeCode: p.employeeCode, punchedAt, direction: p.direction ?? null });
  });
  const stored = valid.length
    ? await ingestMachinePunches({ device, punches: valid, now })
    : [];
  const results: RowResult[] = [...invalid, ...stored.map((r) => ({ ...r, index: valid[r.index].index }))].sort((a, b) => a.index - b.index);
  if (!valid.length) await db.punchDevice.update({ where: { id: device.id }, data: { lastHeartbeatAt: now, lastSeenAt: now, offlineAlertedAt: null } });
  const summary = summarisePunchResults(results);
  if (summary.stored > 0) {
    await writeAudit({ companyId: device.companyId, action: "DEVICE_PUNCHES_INGESTED", entity: "PunchDevice", entityId: device.id, meta: { ...summary } });
  }
  return Response.json({ device: device.code, summary, results });
});

const STATUSES: PunchLogStatus[] = ["PENDING", "PROCESSED", "DUPLICATE", "UNMATCHED", "IGNORED", "ERROR"];

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "devices.manage", "PLANT");
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  if (status && !STATUSES.includes(status as PunchLogStatus)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  const deviceId = url.searchParams.get("deviceId") || undefined;
  const code = url.searchParams.get("code")?.trim();
  const batch = url.searchParams.get("importBatch") || undefined;
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const devices = await deviceScopeWhere(session, scope);
  const employees = await scopedEmployeeWhere(session, scope);
  // A log is visible through its device (machine punches, incl. unmatched
  // codes) or, for app punches without a device, through its employee.
  const where: Prisma.PunchLogWhereInput = {
    companyId: session.companyId,
    ...(status ? { status: status as PunchLogStatus } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(batch ? { importBatch: batch } : {}),
    ...(code ? { employeeCode: { contains: normalizeEmployeeCode(code) } } : {}),
    OR: [{ device: devices }, { deviceId: null, employee: { companyId: session.companyId, AND: [employees] } }],
  };
  const logs = await db.punchLog.findMany({
    where,
    include: {
      device: { select: { code: true, label: true } },
      employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } },
    },
    orderBy: { punchedAt: "desc" },
    take: limit,
  });
  return Response.json({
    logs: logs.map((l) => ({
      id: l.id, punchedAt: l.punchedAt, receivedAt: l.receivedAt, processedAt: l.processedAt,
      direction: l.direction, source: l.source, status: l.status, error: l.error, importBatch: l.importBatch,
      duplicateOfId: l.duplicateOfId, attendanceId: l.attendanceId,
      employeeCode: l.employee?.employeeCode ?? l.employeeCode,
      employeeName: l.employee ? `${l.employee.firstName} ${l.employee.lastName}` : null,
      device: l.device ? { code: l.device.code, label: l.device.label } : null,
    })),
  });
});
