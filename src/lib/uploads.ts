import { ApiError } from "./errors";

/** Bound the entire multipart body, including fields and framing, before parsing.
 * Content-Length is only an early rejection hint; streamed bytes are authoritative.
 */
export async function boundedFormData(
  req: Request,
  maxBytes: number,
): Promise<FormData> {
  const declared = Number(req.headers.get("content-length"));
  if (declared > maxBytes) throw new ApiError(413, "Upload is too large");
  if (!req.body) throw new ApiError(400, "Upload body is required");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(413, "Upload is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return await new Response(body, {
      headers: { "Content-Type": req.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    throw new ApiError(400, "Invalid multipart upload");
  }
}
