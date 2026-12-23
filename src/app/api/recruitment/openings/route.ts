import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { STAGES, openingWhere, remainingHeadcount, requisitionWhere } from "@/lib/recruitment";
import { createOpening, setOpeningOpen } from "@/lib/handlers/requisition";
import { dateOnly, idSchema, orgNames, recruitmentSession } from "../_lib";

/**
 * Job openings. An opening is created only against an APPROVED requisition,
 * for at most the positions not yet filled or held by its other open
 * openings (recruitment.manage).
 *
 * GET   – openings the viewer may see, with candidates per stage
 * POST  – create
 * PATCH – { id, action: "close" | "reopen" }
 */

export const GET = handle(async (req) => {
  const { session, viewer } = await recruitmentSession();
  const url = new URL(req.url);
  const state = url.searchParams.get("state") || "open";
  if (!["open", "closed", "all"].includes(state)) return jsonError("state must be open, closed or all");
  const rows = await db.jobOpening.findMany({
    where: { AND: [openingWhere(viewer), state === "all" ? {} : { isOpen: state === "open" }] },
    include: { requisition: { select: { id: true, title: true, status: true, headcount: true, filledCount: true, reason: true } } },
    orderBy: { postedAt: "desc" },
    take: 300,
  });
  const counts = rows.length
    ? await db.jobApplication.groupBy({ by: ["openingId", "stage"], where: { companyId: session.companyId, openingId: { in: rows.map((r) => r.id) } }, _count: { _all: true } })
    : [];
  const org = await orgNames(session.companyId);
  const openings = rows.map((row) => {
    const stages = Object.fromEntries(STAGES.map((stage) => [stage, counts.find((c) => c.openingId === row.id && c.stage === stage)?._count._all ?? 0]));
    return {
      id: row.id, title: row.title, description: row.description, openings: row.openings, isOpen: row.isOpen, closesOn: row.closesOn, postedAt: row.postedAt,
      department: org.name.department(row.departmentId), designation: org.name.designation(row.designationId), location: org.name.location(row.locationId),
      requisition: row.requisition ? { id: row.requisition.id, title: row.requisition.title, status: row.requisition.status, headcount: row.requisition.headcount, filledCount: row.requisition.filledCount } : null,
      stages, candidates: Object.values(stages).reduce((sum, n) => sum + n, 0),
    };
  });

  // Approved requisitions with free positions, for the create form.
  const approved = viewer.canManage ? await db.jobRequisition.findMany({
    where: { AND: [requisitionWhere(viewer), { status: "APPROVED" }, viewer.plants ? { locationId: { in: viewer.plants } } : {}] },
    include: { openings: { where: { isOpen: true }, select: { openings: true } } },
    orderBy: { createdAt: "desc" },
    take: 300,
  }) : [];
  const requisitions = approved
    .map((r) => ({ id: r.id, title: r.title, location: org.name.location(r.locationId), free: remainingHeadcount(r) - r.openings.reduce((sum, o) => sum + o.openings, 0) }))
    .filter((r) => r.free > 0);
  return Response.json({ openings, requisitions, viewer: { canManage: viewer.canManage } });
});

const createSchema = z.object({
  requisitionId: idSchema,
  title: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  openings: z.number().int().min(1, "Positions must be at least 1").max(500),
  closesOn: dateOnly.nullable().optional(),
});

export const POST = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the opening details"));
  const opening = await db.$transaction((tx) => createOpening(tx, viewer, { ...parsed.data, closesOn: parsed.data.closesOn ?? null }));
  return Response.json({ opening }, { status: 201 });
});

const patchSchema = z.object({ id: idSchema, action: z.enum(["close", "reopen"]) });

export const PATCH = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const opening = await db.$transaction((tx) => setOpeningOpen(tx, viewer, parsed.data.id, parsed.data.action === "reopen"));
  return Response.json({ opening });
});
