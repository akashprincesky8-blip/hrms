"use client";

/**
 * Self-service face enrolment.
 *
 * Used from the employee's own phone. Five frames are captured (look straight,
 * turn slightly left/right, step closer, blink) and averaged on the server so a
 * single blurry photo cannot poison the template. Consent is explicit and is
 * stored with the template; the employee can withdraw it at any time, which
 * immediately revokes the template.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CheckCircle2, Loader2, ScanFace, ShieldOff, Trash2 } from "lucide-react";
import { captureEnrollmentSample, startCamera, stopCamera } from "@/lib/face-client";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";

interface Status {
  enrolled: boolean;
  enrolledAt: string | null;
  samples: number;
  failedLastWeek: number;
}

const TARGET_SAMPLES = 5;
const CONSENT_TEXT =
  "I agree that my face is used to mark my attendance at work. Only a mathematical face signature is stored (no photos), it is used only for attendance verification, and I can ask HR to delete it at any time.";

export default function FaceEnrolment() {
  const [status, setStatus] = useState<Status | null>(null);
  const [phase, setPhase] = useState<"idle" | "capturing" | "saving">("idle");
  const [samples, setSamples] = useState<number[]>([]);
  const [consent, setConsent] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  /** Descriptors stay in memory only; they are uploaded once on save. */
  const descriptorRef = useRef<number[][]>([]);

  const load = useCallback(async () => {
    try {
      setStatus(await api<Status>("/api/biometrics?self=1"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your enrolment");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => { if (videoRef.current) stopCamera(videoRef.current); }, []);

  async function capture() {
    if (!videoRef.current) return;
    setMessage(null);
    setError(null);
    try {
      const video = videoRef.current;
      if (!video.srcObject) await startCamera(video);
      setPhase("capturing");
      const sample = await captureEnrollmentSample(video);
      descriptorRef.current = [...descriptorRef.current, sample.descriptor].slice(-TARGET_SAMPLES);
      setSamples((all) => [...all, sample.quality].slice(-TARGET_SAMPLES));
      const count = descriptorRef.current.length;
      setMessage(
        `Sample ${count} of ${TARGET_SAMPLES} captured (quality ${sample.quality}%). ` +
          (count < TARGET_SAMPLES
            ? "Slightly change your angle (straight, left, right) and capture again."
            : "All samples captured — tick consent and save."),
      );
      setPhase("idle");
    } catch (e) {
      setPhase("idle");
      setError(e instanceof Error ? e.message : "Capture failed");
    }
  }

  async function save() {
    if (!videoRef.current) return;
    if (descriptorRef.current.length < 3) {
      setError("Capture at least three samples before saving");
      return;
    }
    if (!consent) {
      setError("Please read and accept the consent statement");
      return;
    }
    setPhase("saving");
    setError(null);
    try {
      const quality = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
      await post("/api/biometrics", {
        action: "enroll",
        self: true,
        samples: descriptorRef.current.slice(-TARGET_SAMPLES),
        quality,
        consent: true,
        consentText: CONSENT_TEXT,
      });
      descriptorRef.current = [];
      setSamples([]);
      setMessage("Your face is enrolled. You can now punch at the office device.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save your face");
    }
    setPhase("idle");
  }

  async function remove() {
    if (!window.confirm("Delete your stored face signature? You will not be able to punch by face until you enrol again.")) return;
    try {
      // Omitting employeeId means "my own face": the server takes it from the
      // session, so an employee can never target somebody else.
      await post("/api/biometrics", { action: "revoke", reason: "employee withdrew consent" });
      await load();
      setMessage("Your face signature was deleted.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not delete your face signature");
    }
  }

  if (!status) return error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : <Spinner label="Checking your enrolment…" />;

  return (
    <Card
      title="Face attendance"
      subtitle="Punch at the office phone by looking at the camera — no card, no fingerprint hardware."
      action={status.enrolled ? <Badge tone="green"><CheckCircle2 size={11} className="mr-1 inline" />enrolled</Badge> : <Badge tone="amber">not enrolled</Badge>}
    >
      <div className="space-y-3">
        {message && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}
        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {status.enrolled && (
          <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
            <p>
              Enrolled {status.enrolledAt ? new Date(status.enrolledAt).toLocaleDateString() : ""} with {status.samples} samples.
              {status.failedLastWeek > 0 && <> {status.failedLastWeek} recent scans did not match — re-enrol in better light if this continues.</>}
            </p>
            <button className="btn-secondary mt-2" onClick={() => void remove()}>
              <Trash2 size={14} /> Delete my face signature
            </button>
          </div>
        )}

        <div className="overflow-hidden rounded-xl bg-slate-900">
          <video ref={videoRef} playsInline muted className="aspect-[4/3] w-full object-cover" />
        </div>

        <div className="flex items-center gap-2">
          {Array.from({ length: TARGET_SAMPLES }).map((_, i) => (
            <span key={i} className={`h-2 flex-1 rounded-full ${i < descriptorRef.current.length ? "bg-emerald-500" : "bg-slate-200"}`} />
          ))}
        </div>

        <label className="flex items-start gap-2 text-xs text-slate-600">
          <input type="checkbox" className="mt-0.5" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>{CONSENT_TEXT}</span>
        </label>

        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" disabled={phase !== "idle"} onClick={() => void capture()}>
            {phase === "capturing" ? <Loader2 size={15} className="animate-spin" /> : <Camera size={15} />} Capture sample
          </button>
          <button className="btn-primary" disabled={phase !== "idle" || descriptorRef.current.length < 3 || !consent} onClick={() => void save()}>
            {phase === "saving" ? <Loader2 size={15} className="animate-spin" /> : <ScanFace size={15} />} Save my face
          </button>
        </div>
        <p className="flex items-center gap-1 text-[11px] text-slate-400">
          <ShieldOff size={12} /> Photos never leave this phone. Only a face signature is uploaded, and HR cannot view it.
        </p>
        {descriptorRef.current.length === 0 && !status.enrolled && <EmptyState title="No samples yet" hint="Good light, face the camera, no cap or mask." />}
      </div>
    </Card>
  );
}
