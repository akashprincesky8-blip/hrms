import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { OFFER_STATUS_LABELS, STAGES, applicationWhere, assertManage, duplicateCandidate, loadApplicationForUpdate, moveStage } from "@/lib/recruitment";
import { applicationInclude, money, num, peopleNames, recruitmentSession, resumeUrlSchema, serializeApplication } from "../../_lib";
import { lockKey } from "@/lib/db-lock";

type Ctx = { params: Promise<{ id: string }> };

/** Detail: the candidate, every interview with feedback, and (for offer viewers) offers. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  const { id } = await ctx.params;
  const row = await db.jobApplication.findFirst({ where: { AND: [{ id }, applicationWhere(viewer)] }, include: applicationInclude });
  if (!row) return jsonError("Candidate not found", 404);
  const [interviews, offers] = await Promise.all([
    db.interview.findMany({ where: { companyId: session.companyId, applicationId: id }, orderBy: [{ round: "asc" }, { scheduledAt: "asc" }] }),
    viewer.canSeeOffers ? db.offer.findMany({ where: { companyId: session.companyId, applicationId: id }, orderBy: { createdAt: "desc" } }) : Promise.resolve([]),
  ]);
  const nameOf = await peopleNames(viewer, interviews.map((i) => i.interviewerUserId));
  return Response.json({
    application: serializeApplication(viewer, row),
    interviews: interviews.map((i) => ({
      id: i.id, round: i.round, mode: i.mode, scheduledAt: i.scheduledAt, interviewer: nameOf(i.interviewerUserId), interviewerUserId: i.interviewerUserId,
      rating: i.rating, feedback: i.feedback, result: i.result,
      // Out of the pipeline (hired or rejected): feedback would be refused.
      canFeedback: row.stage !== "HIRED" && row.stage !== "REJECTED" && (viewer.canManage || (i.interviewerUserId === session.sub && viewer.interview !== "NONE")),
    })),
    offers: offers.map((o) => ({
      id: o.id, status: o.status, statusLabel: OFFER_STATUS_LABELS[o.status], joiningDate: o.joiningDate, expiresOn: o.expiresOn,
      ctcAnnual: num(o.ctcAnnual), basicMonthly: num(o.basicMonthly), declineReason: o.declineReason, createdAt: o.createdAt,
    })),
  });
});

const editSchema = z.object({
  candidateName: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email("Enter a valid email").max(200).optional(),
  phone: z.string().trim().max(30).regex(/^[0-9+()\-\s]*$/, "Phone may contain only digits, spaces and + - ( )").nullable().optional(),
  source: z.string().trim().max(80).nullable().optional(),
  currentCtc: money.nullable().optional(),
  expectedCtc: money.nullable().optional(),
  noticeDays: z.number().int().min(0).max(365).nullable().optional(),
  resumeUrl: resumeUrlSchema.nullable().optional().or(z.literal("").transform(() => null)),
  notes: z.string().trim().max(2000).nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
}).strict();

/** Edit candidate details (recruitment.manage). */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  assertManage(viewer);
  const { id } = await ctx.params;
  const parsed = editSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the candidate details"));
  const d = parsed.data;
  const updated = await db.$transaction(async (tx) => {
    const current = await loadApplicationForUpdate(tx, viewer, id);
    if (current.stage === "HIRED") throw new ApiError(409, "A hired candidate's record is kept as it was; edit the employee instead");
    const email = d.email?.toLowerCase();
    if (email !== undefined || d.phone !== undefined) {
      await lockKey(tx, `opening-candidates:${current.openingId}`);
      const clash = await duplicateCandidate(tx, current.openingId, email ?? current.email, d.phone !== undefined ? d.phone : current.phone, id);
      if (clash) throw new ApiError(409, `${clash.candidateName} with this email or phone has already applied for this opening`);
    }
    const row = await tx.jobApplication.update({
      where: { id },
      data: { ...d, ...(email !== undefined ? { email } : {}), ...(d.phone !== undefined ? { phone: d.phone || null } : {}) },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "CANDIDATE_UPDATED", entity: "JobApplication", entityId: id,
      // Field names only: CTC figures are pay data.
      meta: { fields: Object.keys(d) } }, tx);
    return row;
  });
  return Response.json({ application: { id: updated.id, stage: updated.stage } });
});

const moveSchema = z.object({
  action: z.literal("move"),
  stage: z.enum(STAGES),
  reason: z.string().trim().max(1000).nullable().optional(),
});

/** Move a candidate between stages (STAGE_TRANSITIONS); rejecting needs a reason. */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { viewer } = await recruitmentSession();
  const { id } = await ctx.params;
  const parsed = moveSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the request"));
  const updated = await db.$transaction((tx) => moveStage(tx, viewer, id, parsed.data.stage, parsed.data.reason));
  return Response.json({ application: { id: updated.id, stage: updated.stage, rejectReason: updated.rejectReason } });
});
