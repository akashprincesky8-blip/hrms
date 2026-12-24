import { ApiError } from "./errors";

/** Default cap for JSON request bodies (1 MiB). */
export const MAX_JSON_BYTES = 1024 * 1024;

/**
 * Read a JSON request body without buffering more than `maxBytes`: refuses an
 * oversized Content-Length up front and stops reading the stream once the cap
 * is passed. Malformed JSON is a 400.
 */
export async function readJson<T = unknown>(req: Request, maxBytes = MAX_JSON_BYTES): Promise<T> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new ApiError(413, "Request body is too large");
  if (!req.body) throw new ApiError(400, "Request body is required");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ApiError(413, "Request body is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new ApiError(400, "Request body must be valid JSON");
  }
}
