/**
 * Proof files of contractor licences and PF/ESI challans: the request body for
 * the documents API (POST /api/documents, ownerKind CONTRACTOR) and its
 * download link. Browser-side helpers; no server imports.
 */
export const PROOF_ACCEPT = "application/pdf,image/jpeg,image/png";
export const PROOF_MAX_BYTES = 3 * 1024 * 1024;

export type ProofTarget = { licenceId: string; challanId?: never } | { challanId: string; licenceId?: never };

/** Multipart body for POST /api/documents. Exported for the unit test. */
export function proofForm(file: File, target: ProofTarget, options: { contractorId?: string; expiry?: string | null; category?: string } = {}): FormData {
  const form = new FormData();
  form.set("ownerKind", "CONTRACTOR");
  form.set("file", file);
  form.set("category", options.category ?? ("licenceId" in target && target.licenceId ? "Licence proof" : "Challan proof"));
  if (options.contractorId) form.set("contractorId", options.contractorId);
  if (options.expiry) form.set("expiry", options.expiry);
  if (target.licenceId) form.set("licenceId", target.licenceId);
  if (target.challanId) form.set("challanId", target.challanId);
  return form;
}

/** Upload a proof file; resolves with the new document id. */
export async function uploadProof(file: File, target: ProofTarget, options: { contractorId?: string; expiry?: string | null } = {}): Promise<string> {
  if (file.size > PROOF_MAX_BYTES) throw new Error("The file is larger than 3 MB");
  const res = await fetch("/api/documents", { method: "POST", body: proofForm(file, target, options) });
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data.id ?? "";
}

export function proofUrl(documentId: string): string {
  return `/api/documents?id=${encodeURIComponent(documentId)}`;
}

