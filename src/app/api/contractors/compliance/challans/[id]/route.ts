import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { challanView, requireComplianceStaff, reviewChallan } from "@/lib/contractor-compliance";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({ action: z.enum(["verify", "reject"]), remarks: z.string().trim().max(500).optional() });

/** HR verifies or rejects (with remarks) a submitted challan — contractors.compliance. */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "verify");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the review"));
  const challan = await db.$transaction((tx) => reviewChallan(tx, session, id, parsed.data.action === "verify" ? "VERIFY" : "REJECT", parsed.data.remarks));
  return Response.json({ challan: challanView(challan) });
});
