import { z } from "zod";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { clientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";
import { aiComplete, buildInsightsPrompt, type InsightType } from "@/lib/ai";
import { buildReportRows } from "@/lib/reports";
import { monthSchema } from "@/lib/validation";
import { Pseudonymiser } from "@/lib/ai-privacy";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";

/**
 * POST /api/ai/insights — narrative analysis of a monthly report.
 * The rows are recomputed server-side with the same rule engine the
 * Reports page uses, so the AI only ever sees verified numbers.
 *
 * reports.view decides whose rows are included (managers: their team;
 * plant-limited users: their plants). Names and employee codes are replaced by
 * placeholders before the rows reach the model and mapped back in the text.
 */

const insightsSchema = z.object({
  month: monthSchema,
  type: z.enum(["attendance", "late", "overtime"]).default("attendance"),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const scope = await requirePermission(session, "reports.view", "TEAM");

  const limit = await sharedRateLimit(`ai-insights:${session.sub}:${clientIp(req)}`, 6, 60_000);
  if (!limit.allowed) {
    return Response.json(
      { error: `Too many AI requests — try again in ${limit.retryAfterSeconds}s` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds ?? 60) } }
    );
  }

  const parsed = insightsSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid request"));

  const rows = await buildReportRows(session.companyId, parsed.data.month, parsed.data.type, await scopedEmployeeWhere(session, scope));
  if (rows.length === 0) return jsonError("No report data for this month — generate insights after attendance exists");
  const privacy = new Pseudonymiser();
  const masked = rows.map((row) => {
    const name = typeof row.name === "string" ? row.name : "";
    const code = typeof row.employeeCode === "string" ? row.employeeCode : "";
    const tokens = privacy.addPerson({ name, code });
    // Short names/codes are not matched in free text, but each row still gets its own placeholder.
    return { ...row, name: tokens.name ?? privacy.token("PERSON", name, `row:${name}`), employeeCode: tokens.code ?? privacy.token("EMP", code, `row:${code}`) };
  });

  const insights = await aiComplete({
    system:
      "You are a pragmatic HR data analyst. You only state figures that appear in the provided data and always give actionable advice.",
    messages: [
      {
        role: "user",
        content: buildInsightsPrompt(parsed.data.month, parsed.data.type as InsightType, masked),
      },
    ],
    timeoutMs: 60_000,
    pseudonymiser: privacy,
  });

  return Response.json({ insights, rowCount: rows.length });
});
