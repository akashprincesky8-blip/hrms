import { z } from "zod";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { clientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";
import {
  aiComplete,
  buildAnnouncementPrompt,
  extractJson,
  ANNOUNCEMENT_TONES,
  type AnnouncementTone,
} from "@/lib/ai";
import { Pseudonymiser } from "@/lib/ai-privacy";
import { db } from "@/lib/db";

/**
 * POST /api/ai/announcement — draft a polished announcement from key points.
 * Returns a {title, body} suggestion; the caller still publishes it manually,
 * so a human always reviews what goes out to every dashboard.
 *
 * Employee names, codes and personal identifiers in the key points are
 * replaced by placeholders before they reach the model, and put back in the
 * draft.
 */

const draftSchema = z.object({
  points: z.string().min(10, "Describe the announcement in at least 10 characters").max(800),
  tone: z.enum(ANNOUNCEMENT_TONES).default("formal"),
});

interface Draft { title: string; body: string }

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);

  const limit = await sharedRateLimit(`ai-announce:${session.sub}:${clientIp(req)}`, 5, 60_000);
  if (!limit.allowed) {
    return Response.json(
      { error: `Too many AI requests — try again in ${limit.retryAfterSeconds}s` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds ?? 60) } }
    );
  }

  const parsed = draftSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid request"));

  const privacy = new Pseudonymiser();
  const people = await db.employee.findMany({
    where: { companyId: session.companyId, status: { not: "EXITED" } },
    select: { firstName: true, lastName: true, employeeCode: true, email: true, phone: true },
    take: 5000,
  });
  for (const person of people) privacy.addPerson({ name: `${person.firstName} ${person.lastName}`, code: person.employeeCode, email: person.email, phone: person.phone });

  const text = await aiComplete({
    system:
      "You write crisp internal company announcements for an HRMS. Output only valid JSON — no markdown fences, no commentary.",
    messages: [{ role: "user", content: buildAnnouncementPrompt(parsed.data.points, parsed.data.tone as AnnouncementTone) }],
    pseudonymiser: privacy,
  });

  const draft = extractJson<Draft>(text);
  if (!draft || typeof draft.title !== "string" || typeof draft.body !== "string") {
    return jsonError("AI returned an unexpected format — please try again", 502);
  }

  return Response.json({
    draft: {
      title: draft.title.slice(0, 150),
      body: draft.body.slice(0, 2000),
    },
  });
});
