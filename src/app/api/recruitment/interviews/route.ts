import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { INTERVIEW_MODES, INTERVIEW_RESULTS, applicationWhere, cancelInterview, scheduleInterview, updateInterview } from "@/lib/recruitment";
import { idSchema, peopleNames, recruitmentSession } from "../_lib";

/**
 * Interview rounds.
 *
 * GET   – ?mine=1 for the interviews assigned to the viewer; otherwise every
 *         interview of the candidates the viewer may see plus their own
 * POST  – schedule a round (recruitment.manage); the candidate moves to INTERVIEW
 * PATCH – { id, rating?, feedback?, result? } by the interviewer
 *         (recruitment.interview) or HR; { id, scheduledAt?, mode?,
 *         interviewerUserId? } by HR while the result is pending;
 *         { id, action: "cancel" } by HR
 */

export const GET = handle(async (req) => {
  const { session, viewer } = await recruitmentSession();
  const url = new URL(req.url);
  const mine = url.searchParams.get("mine") === "1";
  const upcoming = url.searchParams.get("upcoming") === "1";
  const rows = await db.interview.findMany({
    where: { AND: [
      { companyId: session.companyId },
      mine ? { interviewerUserId: session.sub } : { OR: [{ interviewerUserId: session.sub }, { application: applicationWhere(viewer) }] },
      upcoming ? { result: "PENDING" } : {},
    ] },
    include: { application: { select: { id: true, candidateName: true, stage: true, opening: { select: { id: true, title: true } } } } },
    orderBy: [{ scheduledAt: upcoming ? "asc" : "desc" }],
    take: 500,
  });
  const nameOf = await peopleNames(viewer, rows.map((r) => r.interviewerUserId));

  // Interviewer pick-list for HR: active logins whose role may record feedback.
  let interviewers: { id: string; name: string; role: string }[] = [];
  if (viewer.canManage) {
    const users = await db.user.findMany({
      where: { companyId: session.companyId, isActive: true, role: { not: "CONTRACTOR" } },
      select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true } } },
      orderBy: { email: "asc" },
      take: 2000,
    });
    const allowed = new Map<string, boolean>();
    for (const role of new Set(users.map((u) => u.role))) allowed.set(role, (await permissionScope({ companyId: session.companyId, role }, "recruitment.interview")) !== "NONE");
    interviewers = users.filter((u) => allowed.get(u.role)).map((u) => ({ id: u.id, role: u.role, name: [u.employee?.firstName, u.employee?.lastName].filter(Boolean).join(" ").trim() || u.email }));
  }

  return Response.json({
    interviews: rows.map((row) => {
      // A hired or rejected candidate is out of the pipeline: feedback and rescheduling would be refused.
      const closed = row.application.stage === "HIRED" || row.application.stage === "REJECTED";
      return {
        id: row.id, round: row.round, mode: row.mode, scheduledAt: row.scheduledAt, rating: row.rating, feedback: row.feedback, result: row.result,
        interviewerUserId: row.interviewerUserId, interviewer: nameOf(row.interviewerUserId), mine: row.interviewerUserId === session.sub,
        application: { id: row.application.id, candidateName: row.application.candidateName, stage: row.application.stage, opening: row.application.opening },
        canFeedback: !closed && (viewer.canManage || (row.interviewerUserId === session.sub && viewer.interview !== "NONE")),
        canReschedule: !closed && viewer.canManage && row.result === "PENDING",
      };
    }),
    interviewers,
    modes: INTERVIEW_MODES, results: INTERVIEW_RESULTS,
    viewer: { canManage: viewer.canManage, canInterview: viewer.interview !== "NONE" },
  });
});

const when = z.string().trim().datetime({ offset: true, message: "Interview time must be a date and time" }).transform((value) => new Date(value));

const scheduleSchema = z.object({
  applicationId: idSchema,
  round: z.number().int().min(1).max(20).nullable().optional(),
  mode: z.enum(INTERVIEW_MODES).default("IN_PERSON"),
  scheduledAt: when,
  interviewerUserId: idSchema.nullable().optional(),
});

export const POST = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const parsed = scheduleSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the interview details"));
  const interview = await db.$transaction((tx) => scheduleInterview(tx, viewer, parsed.data));
  return Response.json({ interview }, { status: 201 });
});

const patchSchema = z.union([
  z.object({ id: idSchema, action: z.literal("cancel") }).strict(),
  z.object({
    id: idSchema,
    rating: z.number().int().min(1, "Rating is 1 to 5").max(5, "Rating is 1 to 5").nullable().optional(),
    feedback: z.string().trim().max(4000).nullable().optional(),
    result: z.enum(INTERVIEW_RESULTS).optional(),
    scheduledAt: when.optional(),
    mode: z.enum(INTERVIEW_MODES).optional(),
    interviewerUserId: idSchema.nullable().optional(),
  }).strict(),
]);

export const PATCH = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the interview details"));
  const body = parsed.data;
  if ("action" in body) {
    await db.$transaction((tx) => cancelInterview(tx, viewer, body.id));
    return Response.json({ ok: true });
  }
  const { id, ...update } = body;
  const interview = await db.$transaction((tx) => updateInterview(tx, viewer, id, update));
  return Response.json({ interview });
});
