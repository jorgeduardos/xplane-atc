// Geodesy and navigation math. Spherical-earth formulas (mean radius) are used
// for bearings, cross-track and intersections: at the distances ATC works with
// (< 300 nm) the error vs. WGS-84 is well under 0.5%, far below what matters for
// ATC decisions. Distances that feed thresholds use the same model consistently.

import { angleDiffDeg, normalizeDeg } from '../../shared/units';

export const EARTH_RADIUS_NM = 3440.065;
export const NM_PER_M = 1 / 1852;
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export interface LatLon {
  readonly lat: number;
  readonly lon: number;
}

const toRad = (d: number): number => d * D2R;
const toDeg = (r: number): number => r * R2D;

/** Great-circle distance in nautical miles (haversine). */
export function distanceNm(a: LatLon, b: LatLon): number {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const dφ = φ2 - φ1;
  const dλ = toRad(b.lon - a.lon);
  const h = Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial true bearing from a to b, degrees [0, 360). */
export function bearingTrueDeg(a: LatLon, b: LatLon): number {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const dλ = toRad(b.lon - a.lon);
  const y = Math.sin(dλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return normalizeDeg(toDeg(Math.atan2(y, x)));
}

/** Point reached from `start` after `distNm` along true bearing `brgDeg`. */
export function destination(start: LatLon, brgDeg: number, distNm: number): LatLon {
  const δ = distNm / EARTH_RADIUS_NM;
  const θ = toRad(brgDeg);
  const φ1 = toRad(start.lat);
  const λ1 = toRad(start.lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 =
    λ1 +
    Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: toDeg(φ2), lon: normalizeLon(toDeg(λ2)) };
}

export function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * Cross-track distance (nm) of `p` from the great circle start→end.
 * Positive = right of course, negative = left.
 */
export function crossTrackNm(p: LatLon, start: LatLon, end: LatLon): number {
  const δ13 = distanceNm(start, p) / EARTH_RADIUS_NM;
  const θ13 = toRad(bearingTrueDeg(start, p));
  const θ12 = toRad(bearingTrueDeg(start, end));
  return Math.asin(Math.sin(δ13) * Math.sin(θ13 - θ12)) * EARTH_RADIUS_NM;
}

/** Along-track distance (nm) from `start` to the point abeam `p` on start→end (negative = behind start). */
export function alongTrackNm(p: LatLon, start: LatLon, end: LatLon): number {
  const δ13 = distanceNm(start, p) / EARTH_RADIUS_NM;
  const δxt = crossTrackNm(p, start, end) / EARTH_RADIUS_NM;
  const cos = Math.cos(δxt);
  const at = Math.acos(Math.max(-1, Math.min(1, Math.cos(δ13) / (cos === 0 ? 1e-12 : cos))));
  const θ13 = toRad(bearingTrueDeg(start, p));
  const θ12 = toRad(bearingTrueDeg(start, end));
  return Math.sign(Math.cos(θ13 - θ12)) * at * EARTH_RADIUS_NM;
}

/**
 * True when `p` has passed the fix `to` on the leg from→to: along-track
 * distance from `from` exceeds the leg length. This is a geometric
 * "crossed the perpendicular at the fix" test, not a closest-approach test.
 */
export function hasPassedFix(p: LatLon, from: LatLon, to: LatLon): boolean {
  return alongTrackNm(p, from, to) >= distanceNm(from, to);
}

export interface WindSolution {
  /** Heading (true) to fly to make good the desired track. */
  headingTrueDeg: number;
  /** Wind correction angle, degrees (positive = right). */
  wcaDeg: number;
  groundSpeedKt: number;
}

/**
 * Wind triangle. `windFromTrueDeg` is the direction the wind blows FROM.
 * Returns null when the wind is too strong to hold the track.
 */
export function solveWind(
  desiredTrackTrueDeg: number,
  tasKt: number,
  windFromTrueDeg: number,
  windKt: number,
): WindSolution | null {
  if (tasKt <= 0) return null;
  const rel = toRad(windFromTrueDeg - desiredTrackTrueDeg);
  const sinWca = (windKt * Math.sin(rel)) / tasKt;
  if (Math.abs(sinWca) > 1) return null;
  const wca = Math.asin(sinWca);
  const gs = tasKt * Math.cos(wca) - windKt * Math.cos(rel);
  if (gs <= 0) return null;
  return {
    headingTrueDeg: normalizeDeg(desiredTrackTrueDeg + toDeg(wca)),
    wcaDeg: toDeg(wca),
    groundSpeedKt: gs,
  };
}

/**
 * Turn radius in nm for a standard-rate turn (3°/s), limited to `bankDeg` of
 * bank: slow aircraft fly standard rate; fast ones hit the bank limit and
 * turn wider. Radius = max(standard-rate radius, bank-limited radius).
 */
export function turnRadiusNm(tasKt: number, bankDeg = 25): number {
  const vFps = tasKt * 1.68781;
  const bankLimitedFt = (vFps * vFps) / (32.174 * Math.tan(toRad(bankDeg)));
  const standardRateFt = vFps / toRad(3);
  return Math.max(bankLimitedFt, standardRateFt) / 6076.12;
}

/** Distance before a fix to start a turn of `courseChangeDeg` (fly-by). */
export function turnAnticipationNm(tasKt: number, courseChangeDeg: number, bankDeg = 25): number {
  const r = turnRadiusNm(tasKt, bankDeg);
  const half = toRad(Math.min(Math.abs(courseChangeDeg), 150) / 2);
  return r * Math.tan(half);
}

/**
 * Heading to intercept `courseTrueDeg` from the current position, using an
 * intercept angle that shrinks as cross-track error shrinks (capped).
 */
export function interceptHeadingTrueDeg(
  courseTrueDeg: number,
  crossTrackNmValue: number,
  maxInterceptDeg = 30,
): number {
  const angle = Math.min(maxInterceptDeg, Math.max(0, Math.abs(crossTrackNmValue) * 30));
  // Right of course (positive XTK) → turn left toward course.
  return normalizeDeg(courseTrueDeg - Math.sign(crossTrackNmValue) * angle);
}

export function etaSeconds(distNmValue: number, gsKt: number): number | null {
  return gsKt > 1 ? (distNmValue / gsKt) * 3600 : null;
}

/** Distance needed to lose `altToLoseFt` on a path angle (default 3°). */
export function descentDistanceNm(altToLoseFt: number, pathDeg = 3): number {
  return altToLoseFt / (Math.tan(toRad(pathDeg)) * 6076.12);
}

/** Vertical speed for a path angle at ground speed (fpm, positive number). */
export function descentRateFpm(gsKt: number, pathDeg = 3): number {
  return (gsKt * 6076.12 * Math.tan(toRad(pathDeg))) / 60;
}

export function trueToMag(trueDeg: number, varEastDeg: number): number {
  return normalizeDeg(trueDeg - varEastDeg);
}
export function magToTrue(magDeg: number, varEastDeg: number): number {
  return normalizeDeg(magDeg + varEastDeg);
}

export { angleDiffDeg, normalizeDeg };

// ---- polygons --------------------------------------------------------------

/**
 * Point-in-polygon (ray casting) on lat/lon. Antimeridian-safe: longitudes
 * are unwrapped along the ring's own edges (each edge spans < 180°), and the
 * point is tested at its longitude and ±360°. Unwrapping relative to the
 * point instead (the old method) made rings on the far side of the globe
 * straddle ±180° and "contain" the point, e.g. a Kunming center polygon
 * containing Galveston (found by the Phase 4 installed-data test).
 */
export function pointInPolygon(p: LatLon, ring: readonly LatLon[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const xs = new Array<number>(n);
  xs[0] = (ring[0] as LatLon).lon;
  for (let k = 1; k < n; k++) {
    let d = (ring[k] as LatLon).lon - (ring[k - 1] as LatLon).lon;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    xs[k] = (xs[k - 1] as number) + d;
  }
  const test = (px: number): boolean => {
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = ring[i] as LatLon;
      const b = ring[j] as LatLon;
      if (a.lat > p.lat !== b.lat > p.lat) {
        const ax = xs[i] as number;
        const bx = xs[j] as number;
        const x = ax + ((p.lat - a.lat) / (b.lat - a.lat)) * (bx - ax);
        if (x > px) inside = !inside;
      }
    }
    return inside;
  };
  return test(p.lon) || test(p.lon + 360) || test(p.lon - 360);
}

export interface BBox {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export function bbox(points: readonly LatLon[]): BBox {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
  }
  return { minLat, maxLat, minLon, maxLon };
}

/** Approximate bounding box around a point with radius in nm. */
export function bboxAround(p: LatLon, radiusNm: number): BBox {
  const dLat = radiusNm / 60;
  const dLon = radiusNm / (60 * Math.max(0.01, Math.cos(toRad(p.lat))));
  return { minLat: p.lat - dLat, maxLat: p.lat + dLat, minLon: p.lon - dLon, maxLon: p.lon + dLon };
}

/** Signed angle helper re-exported for detectors. */
export const headingError = (actualDeg: number, targetDeg: number): number =>
  angleDiffDeg(actualDeg, targetDeg);
