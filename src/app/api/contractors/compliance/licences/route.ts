import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { companyDay } from "@/lib/lifecycle";
import { LICENCE_KIND_LABELS, type LicenceKind, assertLicencePlant, createLicence, licenceFields, daysUntil, licencePlantWhere, licenceStatus, requireComplianceStaff } from "@/lib/contractor-compliance";

/** Licences of the company's labour providers (contractors.manage or contractors.compliance). ?contractorId= */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const contractorId = new URL(req.url).searchParams.get("contractorId");
  const today = await companyDay(session.companyId);
  const rows = await db.contractorLicence.findMany({
    where: { companyId: session.companyId, ...(contractorId ? { contractorId } : {}), AND: [await licencePlantWhere(session)] },
    include: { contractor: { select: { name: true } } },
    orderBy: [{ validTo: "asc" }, { createdAt: "asc" }],
    take: 1000,
  });
  return Response.json({
    licences: rows.map((row) => ({
      id: row.id, contractorId: row.contractorId, contractorName: row.contractor.name, kind: row.kind,
      kindLabel: LICENCE_KIND_LABELS[row.kind as LicenceKind] ?? row.kind, number: row.number, locationId: row.locationId,
      issuedOn: row.issuedOn?.toISOString().slice(0, 10) ?? null, validTo: row.validTo?.toISOString().slice(0, 10) ?? null,
      maxWorkers: row.maxWorkers, verified: !!row.verifiedAt, verifiedAt: row.verifiedAt, documentId: row.documentId,
      status: licenceStatus(row.validTo, today), daysLeft: daysUntil(row.validTo, today),
    })),
  });
});

const schema = z.object({ contractorId: z.string().min(1).max(64), ...licenceFields });

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the licence details"));
  const { contractorId, ...input } = parsed.data;
  await assertLicencePlant(session, input.locationId, "Plant");
  const licence = await db.$transaction((tx) => createLicence(tx, session, contractorId, input));
  return Response.json({ licence }, { status: 201 });
});
