import { boundedFormData } from "@/lib/uploads";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import type { DocumentType } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { dateOnlyInTimeZone } from "@/lib/utils";
import { DOCUMENT_TYPES, documentExpiryStatus } from "@/lib/documents";
import { FORM16_PART_A_CATEGORY, hiddenFromEmployee, isForm16PartACategory } from "@/lib/form16-visibility";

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
 * Employee documents, encrypted at rest.
 *
 * ADMIN/HR see every document of the company; everyone else sees only their
 * own. A Form 16 Part A (see src/lib/form16-visibility.ts) stays hidden from
 * its employee, in the list and on download, until that Form 16 is RELEASED.
 */
const privateHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
export const GET = handle(async (req) => {
  const { companyId, employeeId, role, sub } = await requireAuth();
  const admin = ["ADMIN", "HR"].includes(role);
  const where = {
    employee: { companyId },
    ...(admin ? {} : { employeeId: employeeId ?? "" }),
    encrypted: { not: null },
  };
  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    const found = await db.document.findMany({
      where,
      select: {
        id: true,
        category: true,
        type: true,
        uploadedAt: true,
        status: true,
        expiryDate: true,
        verifiedAt: true,
        verifiedBy: admin,
        remarks: admin,
        employee: {
          select: { employeeCode: true, firstName: true, lastName: true },
        },
      },
      orderBy: { uploadedAt: "desc" },
    });
    const hidden = admin ? new Set<string>() : await hiddenFromEmployee(db, found);
    const rows = hidden.size ? found.filter((row) => !hidden.has(row.id)) : found;
    // Expiry is a date-only field: compare with today in the company's zone.
    const today = dateOnlyInTimeZone(new Date(), (await getCompanySettings(companyId)).timezone);
    const withExpiry = rows.map((row) => ({ ...row, expiryStatus: documentExpiryStatus(row.expiryDate, today) }));
    return Response.json(
      {
        rows: withExpiry,
        expiring: withExpiry.filter((row) => row.expiryStatus === "EXPIRING").length,
        expired: withExpiry.filter((row) => row.expiryStatus === "EXPIRED").length,
        admin,
        configured: /^[a-fA-F0-9]{64}$/.test(
          process.env.DOCUMENT_KEY_HEX ?? "",
        ),
      },
      { headers: privateHeaders },
    );
  }
  const row = await db.document.findFirst({ where: { ...where, id } });
  if (!row?.encrypted || !row.mime) return jsonError("Document not found", 404);
  if (!admin && (await hiddenFromEmployee(db, [row])).has(row.id)) return jsonError("Document not found", 404);
  const data = Buffer.from(row.encrypted);
  const decrypt = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
  decrypt.setAuthTag(data.subarray(12, 28));
  decrypt.setAAD(
    Buffer.from(`${companyId}:${row.employeeId}:${row.id}:${row.category}`),
  );
  const bytes = Buffer.concat([
    decrypt.update(data.subarray(28)),
    decrypt.final(),
  ]);
  await writeAudit({
    companyId,
    userId: sub,
    action: "DOCUMENT_DOWNLOADED",
    entity: "Document",
    entityId: id,
  });
  return new Response(bytes, {
    headers: {
      ...privateHeaders,
      "Content-Type": row.mime,
      "Content-Disposition": `attachment; filename="document-${id}.${row.mime.split("/")[1]}"`,
    },
  });
});
export const POST = handle(async (req) => {
  const { companyId, employeeId, role, sub } = await requireAuth();
  const secret = key();
  const form = await boundedFormData(req, 3300000);
  const category = z
    .string()
    .trim()
    .min(2)
    .max(80)
    .safeParse(form.get("category"));
  const file = form.get("file");
  const expiry = form.get("expiry");
  const code = form.get("code");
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
  const admin = ["ADMIN", "HR"].includes(role);
  // The Part A label marks a TRACES certificate HR has not released yet; it is HR's to use.
  if (!admin && isForm16PartACategory(category.data))
    return jsonError(`"${FORM16_PART_A_CATEGORY}" is reserved for the certificate your employer uploads; choose another category`);
  const owner = await db.employee.findFirst({
    where: {
      companyId,
      ...(code && admin
        ? { employeeCode: String(code) }
        : { id: employeeId ?? "" }),
    },
    select: { id: true },
  });
  if (!owner) return jsonError("Employee not found", 404);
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
  encrypt.setAAD(
    Buffer.from(`${companyId}:${owner.id}:${id}:${category.data}`),
  );
  const stored = Buffer.concat([encrypt.update(content), encrypt.final()]);
  await db.$transaction(async (tx) => {
    await tx.document.create({
      data: {
        id,
        name: category.data,
        category: category.data,
        type: type.data,
        employeeId: owner.id,
        fileUrl: `/api/documents?id=${id}`,
        mime,
        expiryDate: expiry ? new Date(String(expiry)) : null,
        encrypted: Buffer.concat([iv, encrypt.getAuthTag(), stored]),
      },
    });
    await writeAudit(
      {
        companyId,
        userId: sub,
        entity: "Document",
        entityId: id,
        action: "DOCUMENT_UPLOADED",
      },
      tx,
    );
  });
  return Response.json({ id }, { status: 201 });
});
export const PATCH = handle(async (req) => {
  const { companyId, employeeId, sub } = await requireAuth(["ADMIN", "HR"]);
  const parsed = z
    .object({
      id: z.string().min(1),
      status: z.enum(["APPROVED", "REJECTED"]),
      remarks: z.string().trim().min(2).max(500),
    })
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter a decision and remarks");
  const { id, status, remarks } = parsed.data;
  await db.$transaction(async (tx) => {
    const result = await tx.document.updateMany({
      where: {
        id,
        employee: { companyId },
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
