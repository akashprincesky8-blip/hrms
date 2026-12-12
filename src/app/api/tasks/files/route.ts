import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { db } from '@/lib/db';
import { ApiError, handle, jsonError, requireAuth } from '@/lib/api';
import { writeAudit } from '@/lib/audit';

/**
 * Private task attachments (≤2 MiB, PDF/JPEG/PNG, encrypted, verified by file
 * signature). Key derivation is domain-separated from employee documents so a
 * document key can never decrypt a task file or another tenant's file.
 */
const MAX = 2 * 1024 * 1024;
const allowed = new Set(['application/pdf', 'image/jpeg', 'image/png']);
const signature = (b: Buffer) =>
  (b.subarray(0, 4).toString() === '%PDF' && 'application/pdf') ||
  (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && 'image/png') ||
  (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && 'image/jpeg') ||
  null;
const key = (companyId: string) => {
  const secret = process.env.DOCUMENT_KEY_HEX ?? '';
  if (!/^[a-fA-F0-9]{64}$/.test(secret)) throw new ApiError(503, 'Private attachments require the document encryption key. Contact the system operator.');
  return createHash('sha256').update(Buffer.concat([Buffer.from(secret, 'hex'), Buffer.from(`task:${companyId}`)])).digest();
};
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
async function task(companyId: string, id: string, sub: string, role: string) {
  const row = await db.hRTask.findFirst({ where: { companyId, id, ...(role === 'HR' ? { assignedTo: sub } : {}) } });
  if (!row) throw new ApiError(404, 'Task not found');
  return row;
}

export const GET = handle(async (req) => {
  const { companyId, sub, role } = await requireAuth(['ADMIN', 'HR']);
  const params = new URL(req.url).searchParams;
  const taskId = params.get('taskId');
  const id = params.get('id');
  if (!taskId) return jsonError('Task is required');
  await task(companyId, taskId, sub, role);
  if (!id) {
    const rows = await db.taskAttachment.findMany({
      where: { taskId, companyId },
      select: { id: true, filename: true, mime: true, size: true, uploadedBy: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return Response.json({ rows }, { headers });
  }
  const row = await db.taskAttachment.findFirst({ where: { id, taskId, companyId } });
  if (!row) return jsonError('Attachment not found', 404);
  const bytes = Buffer.from(row.encrypted);
  const decrypt = createDecipheriv('aes-256-gcm', key(companyId), bytes.subarray(0, 12));
  decrypt.setAuthTag(bytes.subarray(12, 28));
  decrypt.setAAD(Buffer.from(`${companyId}:${row.taskId}:${row.id}`));
  const data = Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]);
  await writeAudit({ companyId, userId: sub, action: 'TASK_ATTACHMENT_DOWNLOADED', entity: 'HRTask', entityId: taskId });
  return new Response(new Uint8Array(data), {
    headers: { ...headers, 'Content-Type': row.mime, 'Content-Disposition': `attachment; filename="${row.filename.replace(/[^\w.\- ]/g, '_')}"` },
  });
});

export const POST = handle(async (req) => {
  const { companyId, sub } = await requireAuth(['ADMIN']);
  // Content-Length may be absent (chunked upload); the decoded file size below
  // is authoritative.
  const declared = Number(req.headers.get('content-length'));
  if (declared > MAX + 512 * 1024) return jsonError('Attachment limit is 2 MB', 413);
  const form = await req.formData();
  const taskId = String(form.get('taskId') ?? '');
  const file = form.get('file');
  await task(companyId, taskId, sub, 'ADMIN');
  if (!(file instanceof File) || !file.size || file.size > MAX) return jsonError('Attach a PDF, JPEG or PNG up to 2 MB');
  const data = Buffer.from(await file.arrayBuffer());
  const mime = signature(data);
  if (!mime || !allowed.has(mime)) return jsonError('Attachment content is not a valid PDF, JPEG or PNG');
  const filename = (file.name || 'attachment').slice(0, 120);
  // The row id is part of the authenticated data, so reserve it first and then
  // write the ciphertext in the same transaction. No plaintext is persisted.
  await db.$transaction(async (tx) => {
    const created = await tx.taskAttachment.create({
      data: { taskId, companyId, filename, mime, size: data.length, encrypted: Buffer.alloc(0), uploadedBy: sub },
    });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(companyId), iv);
    cipher.setAAD(Buffer.from(`${companyId}:${taskId}:${created.id}`));
    // Layout shared with the download route: IV(12) | GCM tag(16) | ciphertext.
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    const encrypted = Buffer.concat([iv, cipher.getAuthTag(), body]);
    await tx.taskAttachment.update({ where: { id: created.id }, data: { encrypted } });
    await writeAudit({ companyId, userId: sub, action: 'TASK_ATTACHMENT_UPLOADED', entity: 'HRTask', entityId: taskId, meta: { attachmentId: created.id } }, tx);
  });
  return Response.json({ ok: true }, { status: 201, headers });
});
