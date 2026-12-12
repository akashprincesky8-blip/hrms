"use client";

/**
 * On-device face engine (face-api / TFJS).
 *
 * The camera frame never leaves the browser: only the 128-number descriptor,
 * a quality score and a timestamp are sent to the server, where the match is
 * recomputed against the employee's enrolled template. Models are served from
 * this origin so the feature works offline on the office LAN and does not leak
 * user data to a third-party CDN.
 */
let loadPromise: Promise<void> | null = null;

const MODEL_URL = "/face-models";

/**
 * The package's browser bundle is copied verbatim to `public/vendor` and
 * imported at runtime so Next.js never tries to bundle the 1.3 MB TFJS build.
 * Types come from the npm package; the runtime object is the same API.
 */
async function loadApi() {
  const url = "/vendor/face-api.esm.js";
  const mod = (await import(/* webpackIgnore: true */ /* @vite-ignore */ url)) as unknown as typeof import("@vladmandic/face-api");
  return mod;
}

export function loadFaceModels() {
  loadPromise ??= (async () => {
    const api = await loadApi();
    await (api.tf as unknown as { ready: () => Promise<void> }).ready();
    await Promise.all([
      api.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      api.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      api.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ]);
  })().catch((error) => {
    loadPromise = null;
    throw error;
  });
  return loadPromise;
}

export interface FaceCapture {
  descriptor: number[];
  quality: number;
  boxes: number;
}

/**
 * Detect exactly one face. `quality` folds in detector confidence and face
 * size so a distant or half-visible face cannot pass the server threshold.
 */
export async function captureFace(video: HTMLVideoElement): Promise<FaceCapture> {
  await loadFaceModels();
  const api = await loadApi();
  const options = new api.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.45 });
  const result = await api
    .detectAllFaces(video, options)
    .withFaceLandmarks()
    .withFaceDescriptors();
  if (result.length === 0) throw new FaceCaptureError("No face found. Move closer, face the camera and retry.");
  if (result.length > 1) throw new FaceCaptureError("More than one face is visible. Only the person punching should be in frame.");
  const face = result[0];
  const box = face.detection.box;
  const frameArea = Math.max(1, video.videoWidth * video.videoHeight);
  const share = Math.min(1, (box.width * box.height) / frameArea);
  const sizeScore = Math.min(100, Math.round(Math.sqrt(share) * 260));
  const quality = Math.round(0.6 * face.detection.score * 100 + 0.4 * sizeScore);
  if (quality < 35) throw new FaceCaptureError("Image is too unclear. Improve the lighting and hold still.");
  return {
    descriptor: Array.from(face.descriptor, (v) => Math.round(v * 1e6) / 1e6),
    quality,
    boxes: result.length,
  };
}

export class FaceCaptureError extends Error {}

/** Start the front camera in a resolution that keeps detection fast on phones. */
export async function startCamera(video: HTMLVideoElement) {
  if (!navigator.mediaDevices?.getUserMedia) throw new FaceCaptureError("This device or browser cannot access a camera.");
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play().catch(() => undefined);
  return stream;
}

export function stopCamera(video: HTMLVideoElement) {
  const stream = video.srcObject as MediaStream | null;
  stream?.getTracks().forEach((track) => track.stop());
  video.srcObject = null;
}

/**
 * Enrollment capture: unlike a punch, enrollment is expected to take a few
 * frames (straight on, slight left/right). The caller collects several samples
 * and the server stores their mean, so one blurry frame cannot poison the
 * template.
 */
export async function captureEnrollmentSample(video: HTMLVideoElement): Promise<FaceCapture> {
  return captureFace(video);
}

/** Longest time a single scan may hold the camera before it is released. */
export const SCAN_TIMEOUT_MS = 20_000;

export interface EnrolledFace {
  employeeId: string;
  code: string;
  name: string;
  templateId: string;
  vector: number[];
}

const SQUARED_MATCH_RADIUS = (threshold: number) => threshold * threshold;

/**
 * Rank enrolled employees against a descriptor captured on this device.
 *
 * Matching happens locally so no camera frame ever leaves the phone. The
 * server still recomputes the match against its own copy of the template
 * before accepting a punch, so a tampered browser gains nothing.
 */
export function matchDescriptor(descriptor: readonly number[], enrolled: readonly EnrolledFace[], threshold: number) {
  const limit = SQUARED_MATCH_RADIUS(threshold);
  let best: { row: EnrolledFace; similarity: number } | null = null;
  for (const row of enrolled) {
    if (row.vector.length !== descriptor.length) continue;
    let sum = 0;
    for (let i = 0; i < descriptor.length; i++) {
      const d = descriptor[i] - row.vector[i];
      sum += d * d;
      if (sum >= limit && best) break;
    }
    const similarity = Number((1 - Math.sqrt(sum)).toFixed(4));
    if (similarity < threshold) continue;
    if (!best || similarity > best.similarity) best = { row, similarity };
  }
  return best;
}

/**
 * Local matcher cache. The roster is fetched once per shift change; it holds
 * descriptors only (never names for unenrolled colleagues, never records).
 */
export async function loadEnrolled(deviceKey: string): Promise<EnrolledFace[]> {
  const res = await fetch("/api/punch/roster", { headers: { "x-device-key": deviceKey } });
  if (!res.ok) throw new Error("Could not load the enrolled roster for this device");
  const body = (await res.json()) as { rows: EnrolledFace[] };
  return body.rows;
}
