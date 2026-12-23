import { z } from "zod";
import type { OfferStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { logError } from "@/lib/logger";
import { LIVE_OFFER, OFFER_STATUS_LABELS, applicationWhere, assertManage, offerWhere } from "@/lib/recruitment";
import { createOffer, expireOffers } from "@/lib/handlers/offer";
import { dateOnly, idSchema, offerInclude, optionalId, orgNames, plantOptions, recruitmentSession, serializeOffer } from "../_lib";

/**
 * Offers (recruitment.manage; read also by recruitment.offer.approve).
 *
 * GET  – offers within the viewer's plants (APPROVED / SENT offers past their
 *        expiry become EXPIRED first) plus the create form's pick-lists
 * POST – create from a candidate at the interview or offer stage; `submit`
 *        (default true) sends it for OFFER approval
 */

const STATUSES = Object.keys(OFFER_STATUS_LABELS) as OfferStatus[];

export const GET = handle(async (req) => {
  const { session, viewer } = await recruitmentSession();
  if (!viewer.canSeeOffers) return jsonError("You do not have permission for this action", 403);
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  if (status && !STATUSES.includes(status as OfferStatus)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  await db.$transaction((tx) => expireOffers(tx, session.companyId)).catch((error) => logError("offers", error, { step: "expire" }));
  const rows = await db.offer.findMany({
    where: { AND: [offerWhere(viewer), status ? { status: status as OfferStatus } : {}] },
    include: offerInclude,
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const org = await orgNames(session.companyId);
  const offers = await serializeOffer(viewer, rows, org);

  let options = null;
  if (viewer.canManage) {
    const [candidates, structures, templates] = await Promise.all([
      db.jobApplication.findMany({
        where: { AND: [applicationWhere(viewer), { stage: { in: ["INTERVIEW", "OFFER"] } }, { offers: { none: { status: { in: LIVE_OFFER } } } }] },
        select: { id: true, candidateName: true, opening: { select: { title: true, designationId: true, departmentId: true, locationId: true } } },
        orderBy: { candidateName: "asc" },
        take: 1000,
      }),
      db.salaryStructure.findMany({ where: { companyId: session.companyId, isActive: true }, select: { id: true, name: true, isDefault: true }, orderBy: { name: "asc" } }),
      db.letterTemplate.findMany({ where: { companyId: session.companyId, kind: "OFFER", isActive: true }, select: { id: true, name: true }, orderBy: { updatedAt: "desc" } }),
    ]);
    options = {
      candidates: candidates.map((c) => ({ id: c.id, candidateName: c.candidateName, opening: c.opening.title, designationId: c.opening.designationId, departmentId: c.opening.departmentId, locationId: c.opening.locationId })),
      structures, templates,
      departments: org.departments, designations: org.designations, plants: plantOptions(viewer, org.locations),
    };
  }
  return Response.json({ offers, options, viewer: { canManage: viewer.canManage } });
});

const createSchema = z.object({
  applicationId: idSchema,
  designationId: optionalId, departmentId: optionalId, locationId: optionalId, structureId: optionalId,
  basicMonthly: z.number().finite().positive("Enter the monthly basic salary").max(100_000_000),
  ctcAnnual: z.number().finite().positive("Enter the annual CTC").max(10_000_000_000),
  joiningDate: dateOnly,
  expiresOn: dateOnly,
  submit: z.boolean().default(true),
});

export const POST = handle(async (req) => {
  const { viewer } = await recruitmentSession();
  assertManage(viewer);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the offer details"));
  const offer = await db.$transaction((tx) => createOffer(tx, viewer, parsed.data));
  return Response.json({ offer: { id: offer.id, status: offer.status, approvalRequestId: offer.approvalRequestId } }, { status: 201 });
});
