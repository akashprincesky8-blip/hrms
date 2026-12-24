/**
 * 1:N face matching, pure (no database, no browser APIs).
 *
 * The office kiosk sends only the descriptor it captured; the server ranks
 * every enrolled template of the company with this function and decides who
 * the face belongs to. Stored templates are never sent to a device.
 */

export interface EnrolledFace {
  employeeId: string;
  code: string;
  name: string;
  templateId: string;
  vector: number[];
}

/**
 * A stored template vector (FaceTemplate.vector, a JSON column) as numbers, or
 * null when it is missing or not a non-empty array of finite numbers. Read
 * every stored vector through this before matching.
 */
export function storedVector(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every((n) => typeof n === "number" && Number.isFinite(n)) ? (value as number[]) : null;
}

/**
 * Closest enrolled face whose similarity (1 - euclidean distance) reaches
 * `threshold`, or null. Rows of a different length are skipped. A row is
 * abandoned as soon as its partial distance already rules it out, so a large
 * roster stays cheap without ever accepting a wrong row.
 */
export function matchDescriptor<T extends { vector: readonly number[] }>(descriptor: readonly number[], enrolled: readonly T[], threshold: number) {
  // similarity >= threshold  <=>  squared distance <= (1 - threshold)^2
  const radius = Math.max(0, 1 - threshold);
  const limit = radius * radius;
  let best: { row: T; similarity: number; distance: number } | null = null;
  for (const row of enrolled) {
    if (row.vector.length !== descriptor.length || descriptor.length === 0) continue;
    let sum = 0;
    let ruledOut = false;
    for (let i = 0; i < descriptor.length; i++) {
      const d = descriptor[i] - row.vector[i];
      sum += d * d;
      if (sum > limit) {
        ruledOut = true;
        break;
      }
    }
    if (ruledOut) continue;
    const distance = Math.sqrt(sum);
    const similarity = Number((1 - distance).toFixed(4));
    if (similarity < threshold) continue;
    if (!best || distance < best.distance) best = { row, similarity, distance };
  }
  return best;
}

/**
 * A live camera capture never reproduces an enrolled template (the mean of
 * several captures) to this precision. A descriptor this close is a copy of
 * the stored vector being replayed, not a face in front of the camera.
 */
export const REPLAY_MAX_DISTANCE = 0.001;

export function looksReplayed(distance: number) {
  return distance < REPLAY_MAX_DISTANCE;
}
