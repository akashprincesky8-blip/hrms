import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { companyDay } from "@/lib/lifecycle";
import { validMonth } from "@/lib/validation";
import {
  CHALLAN_STATUSES, challanSchema, challanView, requireComplianceStaff, requirePortalContractor, rosterSize, submitChallan,
} from "@/lib/contractor-compliance";

/**
 * PF/ESI challans of labour providers.
 *
 * GET  HR (contractors.manage / contractors.compliance): every provider,
 *      ?status= ?month= ?contractorId=. A provider login (contractors.portal):
 *      its own challans only, whatever the query says.
 * POST a provider login submits its own challan; HR with contractors.compliance
 *      may record one for a provider it names (`contractorId`).
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  const params = new URL(req.url).searchParams;
  const status = params.get("status") ?? "";
  const month = params.get("month") ?? "";
  if (status && !(CHALLAN_STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${CHALLAN_STATUSES.join(", ")}`);
  if (month && !validMonth(month)) return jsonError("Month must be in YYYY-MM format");
  let contractorId: string | null;
  if (session.role === "CONTRACTOR") contractorId = await requirePortalContractor(session);
  else {
    await requireComplianceStaff(session, "view");
    contractorId = params.get("contractorId");
  }
  const where: Prisma.ContractorChallanWhereInput = {
    companyId: session.companyId, ...(contractorId ? { contractorId } : {}), ...(status ? { status } : {}), ...(month ? { month } : {}),
  };
  const rows = await db.contractorChallan.findMany({ where, include: { contractor: { select: { name: true } } }, orderBy: [{ month: "desc" }, { kind: "asc" }], take: 500 });
  const sizes = new Map<string, number>();
  for (const m of new Set(rows.map((row) => row.month))) {
    const counts = await rosterSize(db, session.companyId, m, [...new Set(rows.filter((row) => row.month === m).map((row) => row.contractorId))]);
    for (const [id, n] of counts) sizes.set(`${id}:${m}`, n);
  }
  return Response.json({
    challans: rows.map((row) => challanView(row, { contractorName: row.contractor.name, rosterSize: sizes.get(`${row.contractorId}:${row.month}`) ?? 0 })),
  });
});

const hrSchema = challanSchema.extend({ contractorId: z.string().min(1).max(64) });

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  const body = await req.json().catch(() => null);
  let contractorId: string;
  let input: z.infer<typeof challanSchema>;
  if (session.role === "CONTRACTOR") {
    contractorId = await requirePortalContractor(session);
    const parsed = challanSchema.safeParse(body);
    if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the challan details"));
    input = parsed.data;
  } else {
    await requireComplianceStaff(session, "verify");
    const parsed = hrSchema.safeParse(body);
    if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the challan details"));
    ({ contractorId, ...input } = parsed.data);
  }
  const today = await companyDay(session.companyId);
  const challan = await db.$transaction((tx) => submitChallan(tx, session, contractorId, input, today));
  return Response.json({ challan: challanView(challan) }, { status: 201 });
});
