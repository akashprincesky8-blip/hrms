import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { todayISO } from "@/lib/utils";
import { dateOnlySchema } from "@/lib/validation";
import { FILING_SELECT, accessibleScopes, canAccessFiling, filingSession, withScope } from "../access";

/**
 * One statutory filing.
 *
 * GET   — download the stored file exactly as generated (its SHA-256 is in the
 *         X-Content-SHA256 header); every download is audited.
 * PATCH { action: "file", notes? } — GENERATED → FILED (uploaded on the portal).
 * PATCH { action: "challan", challanRef, challanDate, amountPaid, notes? } —
 *         GENERATED/FILED → PAID with the challan details.
 */

type Ctx = { params: Promise<{ id: string }> };

async function load(id: string) {
  const session = await filingSession();
  const filing = await db.statutoryFiling.findFirst({ where: { id, companyId: session.companyId } });
  if (!filing || !canAccessFiling(await accessibleScopes(session), filing.kind, filing.state)) throw new ApiError(404, "Return not found");
  return { session, filing };
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const { id } = await ctx.params;
  const { session, filing } = await load(id);
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "STATUTORY_FILING_DOWNLOADED", entity: "StatutoryFiling", entityId: filing.id,
    meta: { kind: filing.kind, period: filing.period, state: filing.state, sha256: filing.fileSha256 } });
  const type = filing.fileName.endsWith(".txt") ? "text/plain; charset=utf-8" : "text/csv; charset=utf-8";
  const safeName = filing.fileName.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(filing.content, {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${safeName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Content-SHA256": filing.fileSha256,
    },
  });
});

const notes = z.string().trim().max(1000, "Notes are too long").optional();
const patchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("file"), notes }),
  z.object({
    action: z.literal("challan"),
    challanRef: z.string({ error: "Enter the challan reference (CRN / TRRN / challan number)" }).trim().min(3, "Enter the challan reference (CRN / TRRN / challan number)").max(100),
    challanDate: dateOnlySchema,
    amountPaid: z.number({ error: "Enter the amount paid" }).positive("Amount paid must be more than zero").max(10_000_000_000).multipleOf(0.01, "Use at most 2 decimal places"),
    notes,
  }),
], { error: "Choose an action: file or challan" });

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const { id } = await ctx.params;
  const { session, filing } = await load(id);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Invalid request");
  const input = parsed.data;
  const now = new Date();
  let data: Prisma.StatutoryFilingUpdateManyMutationInput;
  let from: ("GENERATED" | "FILED")[];
  if (input.action === "file") {
    if (filing.status !== "GENERATED") return jsonError(`Only a generated return can be marked filed; this one is ${filing.status.toLowerCase()}`, 409);
    from = ["GENERATED"];
    data = { status: "FILED", filedById: session.sub, filedAt: now, ...(input.notes ? { notes: input.notes } : {}) };
  } else {
    if (filing.status !== "GENERATED" && filing.status !== "FILED") return jsonError(`A challan can be recorded only on a generated or filed return; this one is ${filing.status.toLowerCase()}`, 409);
    const { timezone } = await getCompanySettings(session.companyId);
    if (input.challanDate > todayISO(now, timezone)) return jsonError("The challan date cannot be in the future");
    if (input.challanDate < `${filing.period}-01`) return jsonError(`The challan date cannot be before the return period ${filing.period}`);
    from = ["GENERATED", "FILED"];
    data = {
      status: "PAID", challanRef: input.challanRef, challanDate: new Date(`${input.challanDate}T00:00:00.000Z`), amountPaid: input.amountPaid,
      ...(filing.filedAt ? {} : { filedById: session.sub, filedAt: now }),
      ...(input.notes ? { notes: input.notes } : {}),
    };
  }
  const updated = await db.$transaction(async (tx) => {
    const done = await tx.statutoryFiling.updateMany({ where: { id: filing.id, companyId: session.companyId, status: { in: from } }, data });
    if (done.count !== 1) throw new ApiError(409, "This return changed while you were working; reload and try again");
    const row = await tx.statutoryFiling.findFirstOrThrow({ where: { id: filing.id }, select: FILING_SELECT });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, entity: "StatutoryFiling", entityId: filing.id,
      action: input.action === "file" ? "STATUTORY_FILING_FILED" : "STATUTORY_FILING_PAID",
      meta: {
        kind: filing.kind, period: filing.period, state: filing.state, old: { status: filing.status }, new: { status: row.status },
        ...(input.action === "challan" ? { challanRef: input.challanRef, challanDate: input.challanDate, amountPaid: input.amountPaid } : {}),
      },
    }, tx);
    return row;
  });
  return Response.json({ filing: withScope(updated) });
});
