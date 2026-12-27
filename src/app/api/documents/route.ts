import { boundedFormData } from "@/lib/uploads";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import type { DocumentType, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema, paginationMeta, parsePagination } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone } from "@/lib/utils";
import { DOCUMENT_TYPES, EXPIRY_WARNING_DAYS, documentExpiryStatus } from "@/lib/documents";
import { FORM16_PART_A_CATEGORY, hiddenFromEmployee, isForm16PartACategory } from "@/lib/form16-visibility";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { plantEmployeeFilter, scopedEmployeeWhere } from "@/lib/plant-scope";
import { applicationWhere, assertManage, lockRow, recruitViewer } from "@/lib/recruitment";
import { requireModule } from "@/lib/modules";
import { approvalPeople } from "@/lib/approvals";

function key() {
  const value = process.env.DOCUMENT_KEY_HEX ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(value))
    throw new ApiError(
      503,
      "Private document storage requires a dedicated encryption key. Contact the system operator.",
    );
  return Buffer.from(value, "hex");
}

/**
 * Private documents, encrypted at rest (AES-256-GCM; the additional data binds
 * company, employee, document id and category, so a row cannot be moved).
 *
 * Owners (`Document.ownerKind`):
 *   EMPLOYEE   – employee documents. ADMIN/HR see those of the employees at
 *                their plants; everyone else only their own. A Form 16 Part A
 *                (see src/lib/form16-visibility.ts) stays hidden from its
 *                employee, in the list and on download, until it is RELEASED.
 *   CANDIDATE  – a candidate's resume, linked from JobApplication.resumeDocumentId.
 *                Uploaded by recruitment.manage holders; readable by
 *                recruitment.view / recruitment.manage holders who can see
 *                that candidate (their plants).
 *   CONTRACTOR – a labour provider's licence or PF/ESI challan proof, linked
 *                from ContractorLicence.documentId / ContractorChallan.documentId.
 *                Uploaded and read by contractors.compliance or
 *                contractors.manage holders; the provider's own portal login
 *                uploads and reads the proofs of its own licences and challans.
 *
 * Every query is narrowed to the company (Document.companyId, or the
 * employee's company for rows stored before that column existed).
 *
 * GET               ?ownerKind=EMPLOYEE (default) | CANDIDATE | CONTRACTOR,
 *                   &jobApplicationId= / &contractorId=, &page=&pageSize= (50, max 200)
 * GET ?id=          download
 * POST (multipart)  file, category, type?, expiry?, and
 *                     EMPLOYEE:   code (HR: employee code; blank = self)
 *                     CANDIDATE:  ownerKind=CANDIDATE, jobApplicationId
 *                     CONTRACTOR: ownerKind=CONTRACTOR, contractorId (portal: own),
 *                                 licenceId? | challanId? (links the proof)
 * PATCH             verify an employee document (documents.verify)
 */
const privateHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const OWNER_KINDS = ["EMPLOYEE", "CANDIDATE", "CONTRACTOR"] as const;
type OwnerKind = (typeof OWNER_KINDS)[number];
type Session = Awaited<ReturnType<typeof requireAuth>>;

/** Rows of the company: Document.companyId, or the employee's company for old rows. */
const companyDocs = (companyId: string): Prisma.DocumentWhereInput => ({
  OR: [{ companyId }, { companyId: null, employee: { is: { companyId } } }],
});

const isHr = (role: string) => role === "ADMIN" || role === "HR";

const aad = (companyId: string, employeeId: string | null, id: string, category: string | null) =>
  Buffer.from(`${companyId}:${employeeId}:${id}:${category}`);

async function canSeeContractorDocs(session: Session) {
  if (session.role === "CONTRACTOR") return false;
  const [compliance, manage] = await Promise.all([permissionScope(session, "contractors.compliance"), permissionScope(session, "contractors.manage")]);
  return compliance !== "NONE" || manage !== "NONE";
}

/** Document ids a labour provider's licences and challans point at. */
async function contractorDocumentIds(companyId: string, contractorId: string) {
  const [licences, challans] = await Promise.all([
    db.contractorLicence.findMany({ where: { companyId, contractorId, documentId: { not: null } }, select: { documentId: true }, take: 5000 }),
    db.contractorChallan.findMany({ where: { companyId, contractorId, documentId: { not: null } }, select: { documentId: true }, take: 5000 }),
  ]);
  return [...licences, ...challans].map((row) => row.documentId!);
}

/** May the session read this document? (Company already checked by the caller.) */
async function mayRead(session: Session, row: { id: string; ownerKind: string; employeeId: string | null; category: string | null }) {
  switch (row.ownerKind as OwnerKind) {
    case "EMPLOYEE": {
      if (session.employeeId && row.employeeId === session.employeeId) {
        if (isHr(session.role)) return true;
        return !(await hiddenFromEmployee(db, [row])).has(row.id);
      }
      if (!isHr(session.role) || !row.employeeId) return false;
      const plant = await plantEmployeeFilter(session);
      return (await db.employee.count({ where: { id: row.employeeId, companyId: session.companyId, AND: [plant] } })) === 1;
    }
    case "CANDIDATE": {
      if (session.role === "CONTRACTOR") return false;
      const viewer = await recruitViewer(session);
      if (viewer.view === "NONE" && !viewer.canManage) return false;
      return (await db.jobApplication.count({ where: { AND: [{ resumeDocumentId: row.id }, applicationWhere(viewer)] } })) > 0;
    }
    case "CONTRACTOR": {
      if (session.role === "CONTRACTOR") {
        if (!session.contractorId) return false;
        return (await contractorDocumentIds(session.companyId, session.contractorId)).includes(row.id);
      }
      return canSeeContractorDocs(session);
    }
    default:
      return false;
  }
}

const listSelect = {
  id: true, category: true, type: true, uploadedAt: true, status: true, expiryDate: true, verifiedAt: true, ownerKind: true,
  verifiedBy: true, remarks: true,
  employee: { select: { employeeCode: true, firstName: true, lastName: true } },
} satisfies Prisma.DocumentSelect;
type ListRow = Prisma.DocumentGetPayload<{ select: typeof listSelect }>;

/**
 * Review details as the viewer may see them. HR sees who reviewed (by name,
 * not user id) and the remarks; the owner sees why a document was rejected,
 * so they can upload a corrected copy, and nothing else of the review.
 */
async function presentRows(companyId: string, rows: ListRow[], hr: boolean) {
  const people = hr ? await approvalPeople(companyId, rows.map((row) => row.verifiedBy)) : {};
  return rows.map(({ verifiedBy, remarks, ...row }) => (hr
    ? { ...row, verifiedBy: verifiedBy ? people[verifiedBy]?.name ?? "a former user" : null, remarks }
    : { ...row, remarks: row.status === "REJECTED" ? remarks : null }));
}

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const { companyId, employeeId, role, sub } = session;
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const admin = isHr(role);

  if (id) {
    const row = await db.document.findFirst({ where: { AND: [{ id, encrypted: { not: null } }, companyDocs(companyId)] } });
    if (!row?.encrypted || !row.mime || !(await mayRead(session, row))) return jsonError("Document not found", 404);
    const data = Buffer.from(row.encrypted);
    const decrypt = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
    decrypt.setAuthTag(data.subarray(12, 28));
    decrypt.setAAD(aad(companyId, row.employeeId, row.id, row.category));
    const bytes = Buffer.concat([decrypt.update(data.subarray(28)), decrypt.final()]);
    await writeAudit({ companyId, userId: sub, action: "DOCUMENT_DOWNLOADED", entity: "Document", entityId: id, meta: { ownerKind: row.ownerKind } });
    return new Response(bytes, {
      headers: {
        ...privateHeaders,
        "Content-Type": row.mime,
        "Content-Disposition": `attachment; filename="document-${id}.${row.mime.split("/")[1]}"`,
      },
    });
  }

  const ownerParam = url.searchParams.get("ownerKind") || "EMPLOYEE";
  if (!(OWNER_KINDS as readonly string[]).includes(ownerParam)) return jsonError(`ownerKind must be one of ${OWNER_KINDS.join(", ")}`);
  const ownerKind = ownerParam as OwnerKind;
  const pagination = parsePagination(url, { defaultPageSize: 50, maxPageSize: 200 });
  if (!pagination) return jsonError("page and pageSize must be positive integers (pageSize ≤ 200)");
  // Expiry is a date-only field: compare with today in the company's zone.
  const today = dateOnlyInTimeZone(new Date(), (await getCompanySettings(companyId)).timezone);
  const configured = /^[a-fA-F0-9]{64}$/.test(process.env.DOCUMENT_KEY_HEX ?? "");

  let scope: Prisma.DocumentWhereInput;
  if (ownerKind === "EMPLOYEE") {
    if (!admin) {
      // Self-service: the employee's own documents (a short list), minus a
      // Part A not released yet; counted after hiding so nothing leaks.
      const own = await db.document.findMany({
        where: { AND: [{ ownerKind: "EMPLOYEE", employeeId: employeeId ?? "", encrypted: { not: null } }, companyDocs(companyId)] },
        select: listSelect, orderBy: { uploadedAt: "desc" }, take: 2000,
      });
      const hidden = await hiddenFromEmployee(db, own);
      const visible = (await presentRows(companyId, own.filter((row) => !hidden.has(row.id)), false)).map((row) => ({ ...row, expiryStatus: documentExpiryStatus(row.expiryDate, today) }));
      return Response.json({
        rows: visible.slice(pagination.skip, pagination.skip + pagination.take),
        pagination: paginationMeta(visible.length, pagination.page, pagination.pageSize),
        expiring: visible.filter((row) => row.expiryStatus === "EXPIRING").length,
        expired: visible.filter((row) => row.expiryStatus === "EXPIRED").length,
        admin, configured,
      }, { headers: privateHeaders });
    }
    const plant = await plantEmployeeFilter(session);
    scope = { ownerKind: "EMPLOYEE", employee: { is: { companyId, AND: [plant] } } };
  } else if (ownerKind === "CANDIDATE") {
    if (role === "CONTRACTOR") return jsonError("You do not have permission for this action", 403);
    const viewer = await recruitViewer(session);
    if (viewer.view === "NONE" && !viewer.canManage) return jsonError("You do not have permission for this action", 403);
    const applicationId = url.searchParams.get("jobApplicationId");
    const apps = await db.jobApplication.findMany({
      where: { AND: [applicationWhere(viewer), { resumeDocumentId: { not: null } }, applicationId ? { id: applicationId } : {}] },
      select: { resumeDocumentId: true }, take: 5000,
    });
    scope = { ownerKind: "CANDIDATE", id: { in: apps.map((a) => a.resumeDocumentId!) } };
  } else {
    const contractorId = url.searchParams.get("contractorId");
    if (role === "CONTRACTOR") {
      if (!session.contractorId) return jsonError("You do not have permission for this action", 403);
      scope = { ownerKind: "CONTRACTOR", id: { in: await contractorDocumentIds(companyId, session.contractorId) } };
    } else {
      if (!(await canSeeContractorDocs(session))) return jsonError("You do not have permission for this action", 403);
      scope = contractorId ? { ownerKind: "CONTRACTOR", id: { in: await contractorDocumentIds(companyId, contractorId) } } : { ownerKind: "CONTRACTOR" };
    }
  }

  const where: Prisma.DocumentWhereInput = { AND: [scope, { encrypted: { not: null } }, companyDocs(companyId)] };
  const soon = addCalendarDays(today, EXPIRY_WARNING_DAYS);
  const [rows, total, expired, expiring] = await Promise.all([
    db.document.findMany({ where, select: listSelect, orderBy: { uploadedAt: "desc" }, skip: pagination.skip, take: pagination.take }),
    db.document.count({ where }),
    db.document.count({ where: { AND: [where, { expiryDate: { lt: today } }] } }),
    db.document.count({ where: { AND: [where, { expiryDate: { gte: today, lte: soon } }] } }),
  ]);
  return Response.json({
    rows: (await presentRows(companyId, rows, admin)).map((row) => ({ ...row, expiryStatus: documentExpiryStatus(row.expiryDate, today) })),
    pagination: paginationMeta(total, pagination.page, pagination.pageSize),
    expiring, expired, admin, configured,
  }, { headers: privateHeaders });
});

type Owner = { kind: OwnerKind; employeeId: string | null; link?: (tx: Prisma.TransactionClient, id: string) => Promise<Record<string, unknown>> };

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const { companyId, employeeId, role, sub } = session;
  const secret = key();
  const form = await boundedFormData(req, 3300000);
  const category = z.string().trim().min(2).max(80).safeParse(form.get("category"));
  const file = form.get("file");
  const expiry = form.get("expiry");
  const code = form.get("code");
  const ownerParam = String(form.get("ownerKind") || "EMPLOYEE");
  if (!(OWNER_KINDS as readonly string[]).includes(ownerParam)) return jsonError(`ownerKind must be one of ${OWNER_KINDS.join(", ")}`);
  const ownerKind = ownerParam as OwnerKind;
  // Optional structured type; `category` stays the free-text label.
  const rawType = form.get("type");
  const type = z.enum(DOCUMENT_TYPES as [DocumentType, ...DocumentType[]]).safeParse(rawType || "OTHER");
  if (!type.success) return jsonError("Choose a valid document type");
  if (
    !category.success ||
    !(file instanceof File) ||
    !file.size ||
    file.size > 3145728 ||
    (expiry && !dateOnlySchema.safeParse(expiry).success)
  )
    return jsonError("Check document, category and expiry date");
  const admin = isHr(role);
  // The Part A label marks a TRACES certificate HR has not released yet; it is HR's to use.
  if ((!admin || ownerKind !== "EMPLOYEE") && isForm16PartACategory(category.data))
    return jsonError(`"${FORM16_PART_A_CATEGORY}" is reserved for the certificate your employer uploads; choose another category`);

  let owner: Owner;
  if (ownerKind === "EMPLOYEE") {
    if (role === "CONTRACTOR") return jsonError("Employee not found", 404);
    const byCode = !!code && admin;
    const found = await db.employee.findFirst({
      where: {
        companyId,
        ...(byCode ? { employeeCode: String(code) } : { id: employeeId ?? "" }),
        // HR uploads for employees of their plants only.
        ...(byCode ? { AND: [await plantEmployeeFilter(session)] } : {}),
      },
      select: { id: true },
    });
    if (!found) return jsonError("Employee not found", 404);
    owner = { kind: "EMPLOYEE", employeeId: found.id };
  } else if (ownerKind === "CANDIDATE") {
    if (role === "CONTRACTOR") return jsonError("You do not have permission for this action", 403);
    const viewer = await recruitViewer(session);
    assertManage(viewer);
    const applicationId = z.string().trim().min(1).max(64).safeParse(form.get("jobApplicationId"));
    if (!applicationId.success) return jsonError("Choose the candidate");
    owner = {
      kind: "CANDIDATE", employeeId: null,
      link: async (tx, id) => {
        if (!(await lockRow(tx, "JobApplication", applicationId.data, companyId))) throw new ApiError(404, "Candidate not found");
        const application = await tx.jobApplication.findFirst({ where: { AND: [{ id: applicationId.data }, applicationWhere(viewer)] }, select: { id: true, resumeDocumentId: true } });
        if (!application) throw new ApiError(404, "Candidate not found");
        await tx.jobApplication.update({ where: { id: application.id }, data: { resumeDocumentId: id } });
        // The replaced resume is unreachable once unlinked: remove it.
        if (application.resumeDocumentId) {
          await tx.document.deleteMany({ where: { id: application.resumeDocumentId, companyId, ownerKind: "CANDIDATE" } });
        }
        return { jobApplicationId: application.id, replacedDocumentId: application.resumeDocumentId };
      },
    };
  } else {
    await requireModule(companyId);
    const portal = role === "CONTRACTOR";
    if (portal) await requirePermission(session, "contractors.portal");
    else if (!(await canSeeContractorDocs(session))) return jsonError("You do not have permission for this action", 403);
    // A provider's login uploads for its own provider only, whatever it sends.
    const contractorId = portal ? session.contractorId ?? "" : String(form.get("contractorId") ?? "");
    const contractor = contractorId ? await db.contractor.findFirst({ where: { id: contractorId, companyId }, select: { id: true } }) : null;
    if (!contractor) return jsonError("Labour provider not found", 404);
    const licenceId = form.get("licenceId") ? String(form.get("licenceId")) : null;
    const challanId = form.get("challanId") ? String(form.get("challanId")) : null;
    if (licenceId && challanId) return jsonError("Attach the proof to a licence or a challan, not both");
    owner = {
      kind: "CONTRACTOR", employeeId: null,
      link: async (tx, id) => {
        const meta: Record<string, unknown> = { contractorId: contractor.id };
        if (licenceId) {
          const licence = await tx.contractorLicence.findFirst({ where: { id: licenceId, companyId, contractorId: contractor.id }, select: { id: true, verifiedAt: true } });
          if (!licence) throw new ApiError(404, "Licence not found");
          if (portal && licence.verifiedAt) throw new ApiError(409, "This licence is already verified; ask the company to change its proof");
          await tx.contractorLicence.update({ where: { id: licence.id }, data: { documentId: id } });
          meta.licenceId = licence.id;
        }
        if (challanId) {
          const challan = await tx.contractorChallan.findFirst({ where: { id: challanId, companyId, contractorId: contractor.id }, select: { id: true, verifiedAt: true } });
          if (!challan) throw new ApiError(404, "Challan not found");
          if (portal && challan.verifiedAt) throw new ApiError(409, "This challan is already verified; ask the company to change its proof");
          await tx.contractorChallan.update({ where: { id: challan.id }, data: { documentId: id } });
          meta.challanId = challan.id;
        }
        return meta;
      },
    };
  }

  const content = Buffer.from(await file.arrayBuffer());
  const mime =
    content.subarray(0, 5).toString() === "%PDF-"
      ? "application/pdf"
      : content.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
        ? "image/png"
        : content.subarray(0, 3).toString("hex") === "ffd8ff"
          ? "image/jpeg"
          : null;
  if (!mime) return jsonError("Only PDF, JPEG or PNG accepted");
  const id = randomUUID(),
    iv = randomBytes(12),
    encrypt = createCipheriv("aes-256-gcm", secret, iv);
  encrypt.setAAD(aad(companyId, owner.employeeId, id, category.data));
  const stored = Buffer.concat([encrypt.update(content), encrypt.final()]);
  await db.$transaction(async (tx) => {
    await tx.document.create({
      data: {
        id,
        companyId,
        ownerKind: owner.kind,
        name: category.data,
        category: category.data,
        type: type.data,
        employeeId: owner.employeeId,
        fileUrl: `/api/documents?id=${id}`,
        mime,
        expiryDate: expiry ? new Date(String(expiry)) : null,
        encrypted: Buffer.concat([iv, encrypt.getAuthTag(), stored]),
      },
    });
    const linked = owner.link ? await owner.link(tx, id) : {};
    await writeAudit({ companyId, userId: sub, entity: "Document", entityId: id, action: "DOCUMENT_UPLOADED", meta: { ownerKind: owner.kind, ...linked } }, tx);
  });
  return Response.json({ id }, { status: 201 });
});

export const PATCH = handle(async (req) => {
  const session = await requireAuth();
  const { companyId, employeeId, sub } = session;
  // documents.verify (ADMIN/HR by default), within its scope and the user's plants.
  const scope = await requirePermission(session, "documents.verify");
  const parsed = z
    .object({
      id: z.string().min(1),
      status: z.enum(["APPROVED", "REJECTED"]),
      remarks: z.string().trim().min(2).max(500),
    })
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter a decision and remarks");
  const { id, status, remarks } = parsed.data;
  const people = await scopedEmployeeWhere(session, scope);
  await db.$transaction(async (tx) => {
    const result = await tx.document.updateMany({
      where: {
        AND: [companyDocs(companyId), { employee: { is: { companyId, AND: [people] } } }],
        id,
        ownerKind: "EMPLOYEE",
        employeeId: { not: employeeId ?? "" },
        encrypted: { not: null },
        status: "PENDING",
      },
      data: { status, remarks, verifiedAt: new Date(), verifiedBy: sub },
    });
    if (!result.count)
      throw new ApiError(
        409,
        "A different reviewer or pending document is required",
      );
    await writeAudit(
      {
        companyId,
        userId: sub,
        entity: "Document",
        entityId: id,
        action: `DOCUMENT_${status}`,
      },
      tx,
    );
  });
  return Response.json({ ok: true });
});
