"use client";

/**
 * On-device face engine (face-api / TFJS).
 *
 * The camera frame never leaves the browser: only the 128-number descriptor,
 * a quality score and a timestamp are sent to the server, which finds and
 * checks the match itself against the enrolled templates (never sent here). Models are served from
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

/**
 * The 1:N matcher now runs on the server (see src/lib/face-match.ts); it is
 * re-exported here only for code that already imports it from this module.
 */
export { matchDescriptor, type EnrolledFace } from "./face-match";

/** One enrolled employee as the kiosk shows it: names and codes, never a face template. */
export interface KioskRosterEntry {
  employeeId: string;
  code: string;
  name: string;
}

/**
 * Who is enrolled for this device, for the on-screen count. The server never
 * sends stored face templates to a device: the kiosk posts the descriptor it
 * captured and the server finds the match.
 */
export async function loadEnrolled(deviceKey: string): Promise<KioskRosterEntry[]> {
  const res = await fetch("/api/punch/roster", { headers: { "x-device-key": deviceKey } });
  if (!res.ok) throw new Error("Could not load the enrolled roster for this device");
  const body = (await res.json()) as { rows: KioskRosterEntry[] };
  return body.rows;
}

/**
 * A fresh position of this device for a geofenced office (never a cached
 * fix), or null when the browser cannot give one in time.
 */
export function freshDevicePosition(timeoutMs = 10_000): Promise<{ lat: number; lng: number; accuracy: number; locatedAt: string } | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, locatedAt: new Date(pos.timestamp || Date.now()).toISOString() }),
      () => resolve(null),
      { timeout: timeoutMs, enableHighAccuracy: true, maximumAge: 0 },
    );
  });
}
