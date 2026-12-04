import {
  alongTrackNm,
  angleDiffDeg,
  bearingTrueDeg,
  crossTrackNm,
  destination,
  distanceNm,
  normalizeDeg,
  type LatLon,
} from '../geo/geo';
import type { ApproachGeometry } from '../flightstate/context';
import type { MvaIndex } from '../mva/MvaIndex';

// Vectors to the final approach course (FAA JO 7110.65 5-9-1, 5-9-2; D-025).
// Pure geometry: the engine supplies the approach (CIFP), the aircraft
// position, the magnetic variation the simulator reports, and the imported
// MVA charts. Nothing here invents a value: without an MVA covering the whole
// path, or a published FAF altitude, there is no plan.

/** Intercept the final course at most 30° (5-9-2), at least 20° for a definite turn. */
export const MAX_INTERCEPT_DEG = 30;
export const MIN_INTERCEPT_DEG = 20;
/** Join the final at least 2 nm outside the approach gate (5-9-1). */
export const JOIN_OUTSIDE_GATE_NM = 2;
/** Positioning leg: the aircraft turns onto the intercept heading this far before the join point. */
export const TURN_POINT_BEFORE_JOIN_NM = 5;
/** Path sampling for the MVA check. */
export const MVA_SAMPLE_NM = 0.5;

const FT_PER_NM = 6076.12;

export interface FinalCourse {
  approachIdent: string;
  faf: { ident: string; lat: number; lon: number; altFt: number };
  /** Inbound final approach course, true (FAF → next fix). */
  courseTrueDeg: number;
  /** Approach gate, nm outside the FAF: 1 nm, or 5 nm from the threshold if farther (Pilot/Controller Glossary). */
  gateNm: number;
  /** Published vertical path angle (positive degrees), null if CIFP has none. */
  vpaDeg: number | null;
}

/** Final course from resolved approach geometry; a string explains why not. */
export function finalCourse(geom: ApproachGeometry, vpaDeg: number | null): FinalCourse | string {
  const i = geom.fixes.findIndex((f) => f.roles.includes('FAF'));
  const faf = geom.fixes[i];
  const next = geom.fixes[i + 1];
  const thr = geom.fixes.at(-1);
  if (!faf || !next || !thr) return `${geom.ident}: no fix after the FAF in CIFP data`;
  if (faf.minAltFt === null) return `${geom.ident}: no published altitude at the FAF ${faf.ident}`;
  return {
    approachIdent: geom.ident,
    faf: { ident: faf.ident, lat: faf.lat, lon: faf.lon, altFt: faf.minAltFt },
    courseTrueDeg: bearingTrueDeg(faf, next),
    gateNm: Math.max(1, 5 - distanceNm(faf, thr)),
    vpaDeg: vpaDeg !== null && vpaDeg > 0 ? vpaDeg : null,
  };
}

/** Aircraft relative to the extended final: nm outside the FAF, nm off the course (right of outbound > 0). */
export function finalFrame(p: LatLon, f: FinalCourse): { outNm: number; offNm: number } {
  const out = destination(f.faf, normalizeDeg(f.courseTrueDeg + 180), 20);
  return { outNm: alongTrackNm(p, f.faf, out), offNm: crossTrackNm(p, f.faf, out) };
}

/** Point `outNm` outside the FAF on the extended final, `offNm` right of the outbound course. */
function finalPoint(f: FinalCourse, outNm: number, offNm: number): LatLon {
  const outbound = normalizeDeg(f.courseTrueDeg + 180);
  const onLine = destination(f.faf, outbound, outNm);
  return offNm === 0
    ? onLine
    : destination(onLine, normalizeDeg(outbound + (offNm > 0 ? 90 : -90)), Math.abs(offNm));
}

/**
 * Intercept heading (magnetic, multiple of 5) toward the course from `side`
 * (+1 = right of the outbound course), with the largest angle in [20°, 30°].
 */
export function interceptHeading(
  f: FinalCourse,
  side: 1 | -1,
  magVarDeg: number,
): { magDeg: number; trueDeg: number; angleDeg: number } {
  const courseMag = normalizeDeg(f.courseTrueDeg - magVarDeg);
  for (let a = MAX_INTERCEPT_DEG; a >= MIN_INTERCEPT_DEG; a--) {
    const mag = normalizeDeg(Math.round((courseMag + side * a) / 5) * 5);
    const angle = side * angleDiffDeg(mag, courseMag);
    if (angle >= MIN_INTERCEPT_DEG && angle <= MAX_INTERCEPT_DEG)
      return { magDeg: mag || 360, trueDeg: normalizeDeg(mag + magVarDeg), angleDeg: angle };
  }
  // Unreachable: a 10° window always holds a multiple of 5.
  throw new Error('no intercept heading');
}

export type VectorStep =
  /** Turn now onto an intercept heading; joins `joinNm` outside the FAF. */
  | { kind: 'intercept'; headingMagDeg: number; joinNm: number; path: LatLon[] }
  /** Fly toward `turnPoint`, then turn to intercept (the engine re-plans each tick). */
  | {
      kind: 'position';
      headingMagDeg: number;
      joinNm: number;
      turnPoint: LatLon;
      path: LatLon[];
    };

/**
 * One vector from `p`: a direct intercept when it joins at least `minJoinNm`
 * outside the FAF, else a heading to a turn point from which a 30° (or
 * less) intercept joins 1 nm beyond `minJoinNm`.
 */
export function planVector(
  p: LatLon,
  f: FinalCourse,
  magVarDeg: number,
  minJoinNm: number,
): VectorStep {
  const { outNm, offNm } = finalFrame(p, f);
  const side: 1 | -1 = offNm >= 0 ? 1 : -1;
  const hdg = interceptHeading(f, side, magVarDeg);
  const joinNm = outNm - Math.abs(offNm) / Math.tan((hdg.angleDeg * Math.PI) / 180);
  if (joinNm >= minJoinNm) {
    const join = finalPoint(f, joinNm, 0);
    return { kind: 'intercept', headingMagDeg: hdg.magDeg, joinNm, path: [p, join, f.faf] };
  }
  const j = minJoinNm + 1;
  const a = (hdg.angleDeg * Math.PI) / 180;
  const turnPoint = finalPoint(
    f,
    j + TURN_POINT_BEFORE_JOIN_NM * Math.cos(a),
    side * TURN_POINT_BEFORE_JOIN_NM * Math.sin(a),
  );
  const brg = bearingTrueDeg(p, turnPoint);
  const mag = normalizeDeg(Math.round((brg - magVarDeg) / 5) * 5) || 360;
  return {
    kind: 'position',
    headingMagDeg: mag,
    joinNm: j,
    turnPoint,
    path: [p, turnPoint, finalPoint(f, j, 0), f.faf],
  };
}

/** Points every `stepNm` along a polyline (both ends included). */
export function samplePath(path: readonly LatLon[], stepNm = MVA_SAMPLE_NM): LatLon[] {
  const out: LatLon[] = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    const d = distanceNm(a, b);
    const brg = bearingTrueDeg(a, b);
    for (let x = 0; x < d; x += stepNm) out.push(destination(a, brg, x));
  }
  const last = path.at(-1);
  if (last) out.push(last);
  return out;
}

export interface VectorPlan {
  step: VectorStep;
  /** Altitude to maintain until established: ≥ MVA on the whole path, ≥ FAF altitude, hundreds. */
  altFt: number;
  /** Highest MVA on the path and the charts it came from. */
  mvaFt: number;
  notes: string[];
}

/**
 * Vector and altitude together. The altitude is the higher of the MVA along
 * the path (rounded up to 100 ft) and the published FAF altitude; the join
 * point moves out until that altitude is at or below the published vertical
 * path there (never intercept from above).
 */
export function planVectorsToFinal(
  p: LatLon,
  f: FinalCourse,
  magVarDeg: number,
  mva: MvaIndex,
): VectorPlan | string {
  let minJoin = f.gateNm + JOIN_OUTSIDE_GATE_NM;
  const notes: string[] = [];
  if (f.vpaDeg === null)
    notes.push(
      `${f.approachIdent}: no vertical path angle in CIFP; intercept altitude not checked against the glidepath`,
    );
  for (let i = 0; i < 4; i++) {
    const step = planVector(p, f, magVarDeg, minJoin);
    const along = mva.along(samplePath(step.path));
    if (along.floorFt === null)
      return `no imported MVA chart covers ${along.uncoveredAt.lat.toFixed(3)}, ${along.uncoveredAt.lon.toFixed(3)} on the vector path`;
    const altFt = Math.max(Math.ceil(along.floorFt / 100) * 100, f.faf.altFt);
    if (f.vpaDeg === null) return { step, altFt, mvaFt: along.floorFt, notes };
    const perNm = Math.tan((f.vpaDeg * Math.PI) / 180) * FT_PER_NM;
    const needJoin = (altFt - f.faf.altFt) / perNm;
    if (step.joinNm >= needJoin) return { step, altFt, mvaFt: along.floorFt, notes };
    minJoin = Math.max(minJoin, needJoin + 0.5);
  }
  return `no join point keeps the intercept altitude below the ${f.vpaDeg}° path of ${f.approachIdent}`;
}

/**
 * Established on the final: within 0.5 nm of the course, tracking within 30°
 * of it, and not yet past the FAF by more than the final segment.
 */
export function establishedOnFinal(
  p: LatLon,
  trackTrueDeg: number | null,
  f: FinalCourse,
): boolean {
  const { outNm, offNm } = finalFrame(p, f);
  return (
    Math.abs(offNm) <= 0.5 &&
    outNm > -10 &&
    trackTrueDeg !== null &&
    Math.abs(angleDiffDeg(trackTrueDeg, f.courseTrueDeg)) <= 30
  );
}

/** Turn direction from the current heading (magnetic); null when within 5°. */
export function turnTo(
  currentMagDeg: number | null,
  targetMagDeg: number,
): 'left' | 'right' | null {
  if (currentMagDeg === null) return null;
  const d = angleDiffDeg(targetMagDeg, currentMagDeg);
  if (Math.abs(d) < 5) return null;
  return d > 0 ? 'right' : 'left';
}
