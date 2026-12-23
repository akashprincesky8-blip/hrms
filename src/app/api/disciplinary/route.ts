import { z } from "zod";
import type { DisciplinaryStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { companyToday } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { caseInclude, presentCase, raiseCase, SEVERITIES, STATUSES, STATUS_LABELS, visibleCaseIds } from "@/lib/disciplinary";

/**
 * Disciplinary cases the viewer may open: FULL (disciplinary.view scope or an
 * approver of the pending action), cases they raised (summary only) and their
 * own cases once a letter was issued to them. Filters: status, q, employeeId.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  const q = url.searchParams.get("q")?.trim() || "";
  const employeeId = url.searchParams.get("employeeId") || "";
  if (status && !(STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);

  const where: Prisma.DisciplinaryCaseWhereInput = {
    ...(status ? { status: status as DisciplinaryStatus } : {}),
    ...(employeeId ? { employeeId } : {}),
    ...(q ? { OR: [
      { caseNo: { contains: q, mode: "insensitive" } },
      { employee: { OR: [{ firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } }, { employeeCode: { contains: q, mode: "insensitive" } }] } },
    ] } : {}),
  };
  const access = await visibleCaseIds(session, where);
  const rows = access.size ? await db.disciplinaryCase.findMany({ where: { id: { in: [...access.keys()] }, companyId: session.companyId }, include: caseInclude, orderBy: { createdAt: "desc" } }) : [];
  const today = await companyToday(db, session.companyId);
  const cases = rows.map((row) => {
    const view = access.get(row.id)!;
    if (view === "NONE") return null;
    const full = presentCase(row, view, { today }) as Record<string, unknown>;
    return {
      id: row.id, caseNo: row.caseNo, category: row.category, incidentDate: full.incidentDate, status: row.status, statusLabel: STATUS_LABELS[row.status],
      employee: full.employee, action: full.action, actionLabel: full.actionLabel, access: view, createdAt: row.createdAt,
      severity: view === "SUBJECT" ? undefined : row.severity,
      proposedAction: view === "FULL" ? full.proposedAction : undefined,
      replyBy: view === "RAISER" ? undefined : (full.naturalJustice as { replyBy?: string } | undefined)?.replyBy ?? full.replyBy ?? null,
      appealBy: view === "RAISER" ? undefined : full.appealBy ?? null,
    };
  }).filter(Boolean);

  const [viewScope, raiseScope, decideScope] = await Promise.all([
    permissionScope(session, "disciplinary.view"), permissionScope(session, "disciplinary.raise"), permissionScope(session, "disciplinary.decide"),
  ]);
  return Response.json({
    cases,
    statuses: STATUSES.map((value) => ({ value, label: STATUS_LABELS[value] })),
    viewer: { employeeId: session.employeeId ?? null, canView: viewScope !== "NONE", canRaise: raiseScope !== "NONE", canManage: decideScope !== "NONE", viewScope, raiseScope },
  });
});

const text = (max: number) => z.string().trim().min(1).max(max);
const witnessSchema = z.object({
  name: text(120),
  employeeId: z.string().trim().max(64).optional().nullable(),
  statement: z.string().trim().max(4000).optional().nullable(),
});
const raiseSchema = z.object({
  employeeId: text(64),
  category: text(120),
  severity: z.enum(SEVERITIES).default("MINOR"),
  incidentDate: dateOnlySchema,
  description: text(4000),
  witnesses: z.array(witnessSchema).max(20).default([]),
});

/** Raise a case (disciplinary.raise; a manager for their own team by default). Never against oneself. */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "disciplinary.raise", "OWN");
  const parsed = raiseSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the case details"));
  const d = parsed.data;
  if (d.employeeId === session.employeeId) return jsonError("You cannot raise a case against yourself", 403);
  const visible = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
  if (!visible) return jsonError("Employee not found", 404);
  if (d.witnesses.some((w) => w.employeeId)) {
    const ids = [...new Set(d.witnesses.map((w) => w.employeeId).filter((x): x is string => !!x))];
    const found = await db.employee.count({ where: { companyId: session.companyId, id: { in: ids } } });
    if (found !== ids.length) return jsonError("A witness employee was not found", 404);
  }
  const kase = await db.$transaction((tx) => raiseCase(tx, session, { ...d, incidentDate: parseDateOnly(d.incidentDate)!, witnesses: d.witnesses }));
  return Response.json({ case: { id: kase.id, caseNo: kase.caseNo, status: kase.status } }, { status: 201 });
});
