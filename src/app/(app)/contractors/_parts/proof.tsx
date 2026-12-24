"use client";

/**
 * Proof file of a contractor licence or PF/ESI challan.
 *
 * Uploads go to the documents API (ownerKind CONTRACTOR), which stores the
 * file encrypted and links it to the licence or challan; the download link is
 * the same API (`?id=`), which checks who may read it. HR names the provider
 * (`contractorId`); a provider login uploads for itself and the server takes
 * its provider from the session.
 */
import { useRef, useState } from "react";
import { FileText, Upload } from "lucide-react";
import { toast } from "@/components/ui";

import { PROOF_ACCEPT, uploadProof, proofUrl, type ProofTarget } from "@/lib/contractor-proof";

export { PROOF_ACCEPT, uploadProof };

/** "View proof" link plus an upload / replace button (hidden when `canUpload` is false). */
export function ProofCell({ documentId, target, contractorId, expiry, canUpload, label, onUploaded }: {
  documentId: string | null | undefined;
  target: ProofTarget;
  contractorId?: string;
  expiry?: string | null;
  canUpload: boolean;
  /** What the proof is for, used in the accessible names. */
  label: string;
  onUploaded: () => void | Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function pick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      await uploadProof(file, target, { contractorId, expiry });
      toast.success("Proof uploaded");
      await onUploaded();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    }
    setBusy(false);
    if (input.current) input.current.value = "";
  }

  return (
    <span className="inline-flex items-center gap-1">
      {documentId ? (
        <a className="btn-secondary" href={proofUrl(documentId)} target="_blank" rel="noreferrer" aria-label={`View proof of ${label}`}>
          <FileText size={14} /> Proof
        </a>
      ) : (
        <span className="text-xs text-slate-400">No proof</span>
      )}
      {canUpload && (
        <>
          <input ref={input} type="file" accept={PROOF_ACCEPT} className="hidden" aria-label={`Proof file for ${label}`} onChange={(e) => void pick(e.target.files?.[0])} />
          <button type="button" className="btn-secondary" disabled={busy} aria-label={`${documentId ? "Replace" : "Upload"} proof of ${label}`} onClick={() => input.current?.click()}>
            <Upload size={14} /> {busy ? "Uploading..." : documentId ? "Replace" : "Upload"}
          </button>
        </>
      )}
    </span>
  );
}
