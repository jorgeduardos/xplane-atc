import { destination, pointInPolygon, type LatLon } from '../geo/geo';
import type { ApproachFixRole } from '../events/types';
import type { FlightPlan } from '../flightplan/types';
import { approachParts } from '../navdata/parsers/cifp';
import type { AirportDetail, NavDataRepository } from '../navdata/repository';
import { angleDiffDeg } from '../../shared/units';

// Static geometry the flight-state engine needs, resolved once from navdata.
// The engine itself never queries navdata (keeps it pure and replayable).

export interface RunwayGeom {
  airport: string;
  name: string; // "17R/35L"
  ends: { ident: string; lat: number; lon: number; headingTrueDeg: number }[];
  polygon: LatLon[];
}

export interface AirportGeom {
  icao: string;
  lat: number;
  lon: number;
  /** ARINC elevation when available, else apt.dat. */
  elevationFt: number;
  runways: RunwayGeom[];
}

export interface ApproachFix {
  ident: string;
  /** Primary role (first published one, e.g. IF for a fix that is IF and FACF). */
  role: ApproachFixRole;
  /** Every role CIFP gives the fix across the transition and final legs. */
  roles: ApproachFixRole[];
  lat: number;
  lon: number;
  /** Lower altitude limit at the fix (at/above or at), null if none published. */
  minAltFt: number | null;
}

export interface ApproachGeometry {
  airport: string;
  ident: string;
  transition: string | null;
  /** Ordered: transition fixes, then final segment through the MAP. */
  fixes: ApproachFix[];
}

export interface FlightContext {
  plan: FlightPlan | null;
  departure: AirportGeom | null;
  destination: AirportGeom | null;
  /** Other airports whose runways should be recognized (nearby fields). */
  others: AirportGeom[];
  approach: ApproachGeometry | null;
  /** Problems resolving the context (shown in the UI; never guessed around). */
  issues: string[];
}

export const EMPTY_CONTEXT: FlightContext = {
  plan: null,
  departure: null,
  destination: null,
  others: [],
  approach: null,
  issues: [],
};

const M_PER_NM = 1852;

export function runwayGeom(
  airport: string,
  r: AirportDetail['runways'][number],
  marginM = 5,
): RunwayGeom {
  const [a, b] = r.ends;
  const half = (r.widthM / 2 + marginM) / M_PER_NM;
  const hdg = a.headingTrueDeg;
  const polygon = [
    destination(a, hdg - 90, half),
    destination(b, hdg - 90, half),
    destination(b, hdg + 90, half),
    destination(a, hdg + 90, half),
  ];
  return {
    airport,
    name: `${a.ident}/${b.ident}`,
    ends: r.ends.map((e) => ({
      ident: e.ident,
      lat: e.lat,
      lon: e.lon,
      headingTrueDeg: e.headingTrueDeg,
    })),
    polygon,
  };
}

export function airportGeom(a: AirportDetail): AirportGeom {
  return {
    icao: a.icao,
    lat: a.lat,
    lon: a.lon,
    elevationFt: a.navMeta?.elevationFt ?? a.elevationFt,
    runways: a.runways.map((r) => runwayGeom(a.icao, r)),
  };
}

export interface RunwayHit {
  airport: string;
  runway: string;
  /** End whose heading matches `courseTrueDeg` within tolerance, else null. */
  alignedEnd: string | null;
}

export function runwayAt(
  airports: readonly AirportGeom[],
  p: LatLon,
  courseTrueDeg: number,
  alignTolDeg = 15,
): RunwayHit | null {
  for (const a of airports) {
    for (const r of a.runways) {
      if (!pointInPolygon(p, r.polygon)) continue;
      const end = r.ends.find(
        (e) => Math.abs(angleDiffDeg(courseTrueDeg, e.headingTrueDeg)) <= alignTolDeg,
      );
      return { airport: a.icao, runway: r.name, alignedEnd: end?.ident ?? null };
    }
  }
  return null;
}

const roleOf = (l: {
  roles: { iaf: boolean; intermediate: boolean; facf: boolean; faf: boolean; map: boolean };
}): ApproachFixRole =>
  l.roles.faf
    ? 'FAF'
    : l.roles.map
      ? 'MAP'
      : l.roles.iaf
        ? 'IAF'
        : l.roles.intermediate
          ? 'IF'
          : l.roles.facf
            ? 'FACF'
            : 'other';

/** Resolve the plan's approach into ordered fix positions from CIFP + navdata. */
export function resolveApproach(
  repo: NavDataRepository,
  airport: AirportDetail,
  ident: string,
  transition: string | null,
): { approach: ApproachGeometry | null; issue: string | null } {
  const proc = repo.procedure(airport.icao, 'APPCH', ident);
  if (!proc) return { approach: null, issue: `${ident}: approach not found at ${airport.icao}` };
  const parts = approachParts(proc);
  const trans = transition ? parts.transitions.find((t) => t.name === transition) : null;
  if (transition && !trans)
    return { approach: null, issue: `${transition}: not a transition of ${ident}` };
  const legs = [...(trans?.legs ?? []), ...parts.final].filter((l) => l.fix);
  const runways = repo.cifp(airport.icao)?.runways ?? [];
  const fixes: ApproachFix[] = [];
  for (const l of legs) {
    const ident = l.fix as string;
    const role = roleOf(l);
    const minAltFt =
      l.altitude1 &&
      'ft' in l.altitude1 &&
      // ARINC 424 5.29: '+' at or above, blank at; G/H (FAF) and I/J (FACF) on
      // precision approaches: "at" (G, I) or "at or above" (H, J) in the first
      // field, the glideslope altitude in the second.
      (l.altitudeDescription === '+' ||
        l.altitudeDescription === null ||
        /^[GHIJ]$/.test(l.altitudeDescription))
        ? l.altitude1.ft
        : l.altitude1 &&
            'ft' in l.altitude1 &&
            l.altitudeDescription === 'B' &&
            l.altitude2 &&
            'ft' in l.altitude2
          ? l.altitude2.ft
          : null;
    const prev = fixes[fixes.length - 1];
    if (prev && prev.ident === ident) {
      // Transition end == final start (e.g. UCENU: IF on the transition, FACF on the final).
      if (role !== 'other' && !prev.roles.includes(role)) prev.roles.push(role);
      if (prev.role === 'other') prev.role = role;
      prev.minAltFt = prev.minAltFt ?? minAltFt;
      continue;
    }
    let pos: LatLon | null = null;
    if (/^RW\d/.test(ident)) {
      const rw = runways.find((r) => r.ident.trim() === ident);
      pos = rw ? { lat: rw.lat, lon: rw.lon } : null;
    } else {
      const cands = repo
        .resolveWaypoint(ident, airport, { maxNm: 80 })
        .filter((w) => w.kind !== 'airport' && (!l.fixRegion || w.region === l.fixRegion));
      pos = cands[0] ?? null;
    }
    if (!pos)
      return { approach: null, issue: `${ident}: approach fix position not found in navdata` };
    fixes.push({
      ident,
      role,
      roles: role === 'other' ? [] : [role],
      lat: pos.lat,
      lon: pos.lon,
      minAltFt,
    });
  }
  if (!fixes.some((f) => f.role === 'FAF'))
    return { approach: null, issue: `${ident}: no FAF in CIFP data` };
  return { approach: { airport: airport.icao, ident: proc.ident, transition, fixes }, issue: null };
}

/** Build the engine context for a plan (or none) from navdata. */
export function buildFlightContext(
  repo: NavDataRepository,
  plan: FlightPlan | null,
): FlightContext {
  if (!plan) return { ...EMPTY_CONTEXT, issues: [] };
  const issues: string[] = [];
  const dep = repo.airport(plan.departure);
  const des = repo.airport(plan.destination);
  if (!dep) issues.push(`${plan.departure}: not in navdata`);
  if (!des) issues.push(`${plan.destination}: not in navdata`);
  let approach: ApproachGeometry | null = null;
  if (des && plan.approach) {
    const r = resolveApproach(repo, des, plan.approach.ident, plan.approach.transition);
    approach = r.approach;
    if (r.issue) issues.push(r.issue);
  }
  return {
    plan,
    departure: dep ? airportGeom(dep) : null,
    destination: des ? airportGeom(des) : null,
    others: [],
    approach,
    issues,
  };
}
