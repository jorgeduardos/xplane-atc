// Unit conversion constants and helpers. All conversions happen in the
// normalizer or parsers, never ad hoc (see CLAUDE.md rule 7).

export const FT_PER_M = 3.280839895;
export const KT_PER_MPS = 1.943844492;
export const PA_PER_INHG = 3386.389;

export const metersToFeet = (m: number): number => m * FT_PER_M;
export const mpsToKnots = (mps: number): number => mps * KT_PER_MPS;
export const pascalsToInHg = (pa: number): number => pa / PA_PER_INHG;

/** Normalize an angle in degrees to [0, 360). */
export function normalizeDeg(deg: number): number {
  const r = deg % 360;
  return r < 0 ? r + 360 : r;
}

/** Signed smallest difference a - b in degrees, in (-180, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  let d = normalizeDeg(a) - normalizeDeg(b);
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/**
 * X-Plane stores the transponder code as a decimal int whose digits are the
 * octal squawk (e.g. 4521). Returns the 4-character code, or null when the
 * value is not a valid squawk.
 */
export function formatSquawk(raw: number): string | null {
  if (!Number.isInteger(raw) || raw < 0 || raw > 7777) return null;
  const s = raw.toString().padStart(4, '0');
  return /^[0-7]{4}$/.test(s) ? s : null;
}
