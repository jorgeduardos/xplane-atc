import { distanceNm, type LatLon } from '../geo/geo';
import type { RouteNavLookup, RouteWaypoint } from './types';

export type RouteIssue =
  | { kind: 'unknown_identifier'; token: string }
  | { kind: 'unknown_airway'; token: string }
  | { kind: 'not_on_airway'; airway: string; ident: string }
  | { kind: 'no_airway_path'; airway: string; from: string; to: string }
  | { kind: 'airway_without_exit'; airway: string }
  | { kind: 'far_from_previous'; token: string; distNm: number }
  | { kind: 'unsupported_token'; token: string };

export interface ParsedRoute {
  waypoints: RouteWaypoint[];
  issues: RouteIssue[];
}

/** Waypoints farther than this from the previous one are flagged (likely a wrong duplicate). */
const MAX_LEG_NM = 400;

const toWp = (
  w: ReturnType<RouteNavLookup['resolveWaypoint']>[number],
  via: string,
): RouteWaypoint => ({
  ident: w.ident,
  kind: w.kind,
  region: w.kind === 'airport' ? null : w.region,
  navaidType:
    w.kind === 'navaid' &&
    (w.navaidType === 'VOR' || w.navaidType === 'NDB' || w.navaidType === 'DME')
      ? w.navaidType
      : null,
  lat: w.lat,
  lon: w.lon,
  via,
  altFt: null,
});

/**
 * Expand an ICAO-style route string between two airports, e.g.
 * "DCT FOMAH", "V20 SBI DCT FOMAH", "KDWH DCT FOMAH KGLS".
 * Identifiers are resolved nearest to the previous waypoint (they are not
 * globally unique). Nothing is invented: unresolved tokens become issues.
 * SIDs/STARs/approaches are not route tokens here; they're separate fields.
 */
export function parseRoute(
  nav: RouteNavLookup,
  departure: string,
  destination: string,
  routeText: string,
): ParsedRoute {
  const issues: RouteIssue[] = [];
  const dep = nav.airport(departure);
  const des = nav.airport(destination);
  if (!dep) issues.push({ kind: 'unknown_identifier', token: departure.toUpperCase() });
  if (!des) issues.push({ kind: 'unknown_identifier', token: destination.toUpperCase() });
  if (!dep || !des) return { waypoints: [], issues };

  const out: RouteWaypoint[] = [
    {
      ident: dep.icao,
      kind: 'airport',
      region: null,
      navaidType: null,
      lat: dep.lat,
      lon: dep.lon,
      via: 'ADEP',
      altFt: null,
    },
  ];
  const tokens = routeText
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean)
    .filter((t, i, a) => !(i === 0 && t === dep.icao) && !(i === a.length - 1 && t === des.icao));

  let pendingAirway: string | null = null;
  const last = (): RouteWaypoint => out[out.length - 1] as RouteWaypoint;

  for (const tok of tokens) {
    if (tok === 'DCT') {
      if (pendingAirway) issues.push({ kind: 'airway_without_exit', airway: pendingAirway });
      pendingAirway = null;
      continue;
    }
    if (!/^[A-Z0-9]{2,7}$/.test(tok) || /^\d+$/.test(tok)) {
      issues.push({ kind: 'unsupported_token', token: tok });
      continue;
    }
    if (pendingAirway) {
      const expanded = expandAirway(nav, pendingAirway, last(), tok);
      if ('issue' in expanded) issues.push(expanded.issue);
      else out.push(...expanded.waypoints);
      pendingAirway = null;
      continue;
    }
    // A token is an airway if it names one and the previous waypoint is on it.
    if (
      /\d/.test(tok) &&
      /^[A-Z]{1,2}\d{1,4}[A-Z]?$/.test(tok) &&
      nav.airwaySegments(tok).length > 0
    ) {
      const segs = nav.airwaySegments(tok);
      if (segs.some((s) => s.from === last().ident || s.to === last().ident)) {
        pendingAirway = tok;
        continue;
      }
      if (nav.resolveWaypoint(tok, last()).length === 0) {
        issues.push({ kind: 'not_on_airway', airway: tok, ident: last().ident });
        continue;
      }
    }
    const [w] = nav.resolveWaypoint(tok, last());
    if (!w) {
      issues.push({ kind: 'unknown_identifier', token: tok });
      continue;
    }
    const d = distanceNm(last(), w);
    if (d > MAX_LEG_NM)
      issues.push({ kind: 'far_from_previous', token: tok, distNm: Math.round(d) });
    out.push(toWp(w, 'DCT'));
  }
  if (pendingAirway) issues.push({ kind: 'airway_without_exit', airway: pendingAirway });

  out.push({
    ident: des.icao,
    kind: 'airport',
    region: null,
    navaidType: null,
    lat: des.lat,
    lon: des.lon,
    via: 'ADES',
    altFt: null,
  });
  return { waypoints: out, issues };
}

function expandAirway(
  nav: RouteNavLookup,
  airway: string,
  entry: RouteWaypoint,
  exitIdent: string,
): { waypoints: RouteWaypoint[] } | { issue: RouteIssue } {
  const segs = nav.airwaySegments(airway);
  const key = (ident: string, region: string): string => `${ident}|${region}`;
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string): void => {
    const l = adj.get(a) ?? [];
    l.push(b);
    adj.set(a, l);
  };
  for (const s of segs) {
    const a = key(s.from, s.fromRegion);
    const b = key(s.to, s.toRegion);
    if (s.direction !== 'B') add(a, b);
    if (s.direction !== 'F') add(b, a);
  }
  // All endpoints, including nodes with no outgoing edge (exit of a one-way airway).
  const nodes = [
    ...new Set(segs.flatMap((s) => [key(s.from, s.fromRegion), key(s.to, s.toRegion)])),
  ];
  const starts = nodes.filter((n) => n.startsWith(`${entry.ident}|`));
  const preferred = entry.region
    ? starts.filter((n) => n === key(entry.ident, entry.region as string))
    : [];
  const startSet = preferred.length ? preferred : starts;
  if (startSet.length === 0)
    return { issue: { kind: 'not_on_airway', airway, ident: entry.ident } };
  if (!nodes.some((n) => n.startsWith(`${exitIdent}|`)))
    return { issue: { kind: 'not_on_airway', airway, ident: exitIdent } };

  // BFS: shortest hop path from entry to exit along the airway's allowed directions.
  const prev = new Map<string, string | null>(startSet.map((s) => [s, null]));
  const queue = [...startSet];
  let found: string | null = null;
  while (queue.length) {
    const n = queue.shift() as string;
    if (n.startsWith(`${exitIdent}|`) && !startSet.includes(n)) {
      found = n;
      break;
    }
    for (const m of adj.get(n) ?? []) {
      if (!prev.has(m)) {
        prev.set(m, n);
        queue.push(m);
      }
    }
  }
  if (!found)
    return { issue: { kind: 'no_airway_path', airway, from: entry.ident, to: exitIdent } };

  const path: string[] = [];
  for (let n: string | null = found; n && prev.get(n) !== undefined; n = prev.get(n) ?? null) {
    if (startSet.includes(n)) break;
    path.unshift(n);
  }
  const waypoints: RouteWaypoint[] = [];
  let near: LatLon = entry;
  for (const k of path) {
    const [ident, region] = k.split('|') as [string, string];
    const cands = nav
      .resolveWaypoint(ident, near)
      .filter((w) => w.kind !== 'airport' && w.region === region);
    const w = cands[0];
    if (!w) return { issue: { kind: 'unknown_identifier', token: ident } };
    waypoints.push(toWp(w, airway));
    near = w;
  }
  return { waypoints };
}

export function describeIssue(i: RouteIssue): string {
  switch (i.kind) {
    case 'unknown_identifier':
      return `${i.token}: not found in the installed navigation data`;
    case 'unknown_airway':
      return `${i.token}: unknown airway`;
    case 'not_on_airway':
      return `${i.ident} is not on airway ${i.airway}`;
    case 'no_airway_path':
      return `No path along ${i.airway} from ${i.from} to ${i.to} (direction restrictions?)`;
    case 'airway_without_exit':
      return `Airway ${i.airway} needs an exit fix`;
    case 'far_from_previous':
      return `${i.token} is ${i.distNm} nm from the previous waypoint: check the identifier`;
    case 'unsupported_token':
      return `${i.token}: not supported in route strings yet`;
  }
}
