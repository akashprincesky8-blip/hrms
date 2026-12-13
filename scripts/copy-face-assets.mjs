/**
 * Copy the self-hosted face-attendance assets out of the npm package.
 *
 * The app must never load models from a third-party CDN, so `/face-models` and
 * `/vendor/face-api.esm.js` are served from this origin. They are *build
 * artifacts*: copied from `@vladmandic/face-api` (already a dependency) rather
 * than committed, so the repository does not carry ~14 MB of weights and the
 * assets always match the installed version.
 *
 * Runs before `dev` and `build` (npm pre-scripts) and from `npm run demo`;
 * safe to re-run.
 */
import { cp, mkdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "node_modules/@vladmandic/face-api");
const vendor = join(root, "public/vendor");
const models = join(root, "public/face-models");

if (!existsSync(pkg)) {
  console.error("copy-face-assets: @vladmandic/face-api is not installed (run npm install).");
  process.exit(1);
}

await mkdir(vendor, { recursive: true });
await cp(join(pkg, "dist/face-api.esm.js"), join(vendor, "face-api.esm.js"));

// Only the weights the app loads (detector, landmarks, recognition) plus the
// package licence. Replaced wholesale so a stale model cannot linger.
await rm(models, { recursive: true, force: true });
await mkdir(models, { recursive: true });
// The package licence travels with the weights (MIT, © Vladimir Mandic).
await cp(join(pkg, "LICENSE"), join(models, "LICENSE"));
for (const name of [
  "ssd_mobilenetv1_model-weights_manifest.json",
  "ssd_mobilenetv1_model.bin",
  "tiny_face_detector_model-weights_manifest.json",
  "tiny_face_detector_model.bin",
  "face_landmark_68_model-weights_manifest.json",
  "face_landmark_68_model.bin",
  "face_recognition_model-weights_manifest.json",
  "face_recognition_model.bin",
]) {
  await cp(join(pkg, "model", name), join(models, name));
}

const { size } = await stat(join(vendor, "face-api.esm.js"));
console.log(`copy-face-assets: vendor bundle ${(size / 1024 / 1024).toFixed(1)} MB, models in public/face-models`);
