import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { STAGES, STAGE_LABELS, addApplication, applicationWhere, isStage } from "@/lib/recruitment";
import { applicationInclude, idSchema, money, recruitmentSession, resumeUrlSchema, serializeApplication } from "../_lib";

/**
 * Candidates (job applications).
 *
 * GET  – ?openingId= &stage= &q=; candidates the viewer may see. Current and
 *        expected CTC only for recruitment.manage.
 * POST – add a candidate to an open opening (recruitment.manage); the same
 *        email or phone twice in one opening is refused.
 */

export const GET = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const url = new URL(req.url);
  const openingId = url.searchParams.get("openingId") || "";
  const stage = url.searchParams.get("stage") || "";
  if (stage && !isStage(stage)) return jsonError(`stage must be one of ${STAGES.join(", ")}`);
  const q = url.searchParams.get("q")?.trim().slice(0, 80) || "";
  const rows = await db.jobApplication.findMany({
    where: { AND: [
      applicationWhere(viewer),
      openingId ? { openingId } : {},
      stage ? { stage } : {},
      q ? { OR: [{ candidateName: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }, { phone: { contains: q } }] } : {},
    ] },
    include: applicationInclude,
    orderBy: { appliedAt: "desc" },
    take: 500,
  });
  return Response.json({
    applications: rows.map((row) => serializeApplication(viewer, row)),
    stages: STAGES.map((value) => ({ value, label: STAGE_LABELS[value] })),
    viewer: { canManage: viewer.canManage, showPay: viewer.showPay },
  });
});

const createSchema = z.object({
  openingId: idSchema,
  candidateName: z.string().trim().min(2, "Candidate name must be at least 2 characters").max(120),
  email: z.string().trim().email("Enter a valid email").max(200),
  phone: z.string().trim().max(30).regex(/^[0-9+()\-\s]*$/, "Phone may contain only digits, spaces and + - ( )").nullable().optional(),
  source: z.string().trim().max(80).nullable().optional(),
  currentCtc: money.nullable().optional(),
  expectedCtc: money.nullable().optional(),
  noticeDays: z.number().int().min(0).max(365).nullable().optional(),
  resumeUrl: resumeUrlSchema.nullable().optional().or(z.literal("").transform(() => null)),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export const POST = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the candidate details"));
  const application = await db.$transaction((tx) => addApplication(tx, viewer, parsed.data));
  return Response.json({ application: { id: application.id, stage: application.stage } }, { status: 201 });
});
