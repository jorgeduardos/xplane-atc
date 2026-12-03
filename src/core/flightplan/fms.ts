import { z } from 'zod';
import { distanceNm } from '../geo/geo';
import type { FlightPlan, ProcedureRef, RouteNavLookup, RouteWaypoint } from './types';

// X-Plane v11 .fms ("1100 Version"), read and written by X-Plane 12.
// Spec: https://developer.x-plane.com/?article=flightplan-files-v11-fms-file-format
// Files are untrusted input: every field is validated, unknown keys are reported.

const TYPE_TO_KIND: Record<number, RouteWaypoint['kind']> = {
  1: 'airport',
  2: 'navaid',
  3: 'navaid',
  11: 'fix',
  28: 'latlon',
};

const FmsWaypointSchema = z.object({
  type: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(11), z.literal(28)]),
  ident: z.string().min(1).max(12),
  via: z.string().min(1).max(12),
  altFt: z.number().min(-2000).max(60000),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});
export type FmsWaypoint = z.infer<typeof FmsWaypointSchema>;

export interface FmsFile {
  cycle: string | null;
  adep: string | null;
  dep: string | null;
  depRwy: string | null;
  sid: string | null;
  sidTrans: string | null;
  ades: string | null;
  des: string | null;
  desRwy: string | null;
  star: string | null;
  starTrans: string | null;
  app: string | null;
  appTrans: string | null;
  waypoints: FmsWaypoint[];
}

export interface FmsParseResult {
  file: FmsFile | null;
  errors: string[];
  warnings: string[];
}

const MAX_BYTES = 256 * 1024;

export function parseFms(text: string): FmsParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (text.length > MAX_BYTES)
    return { file: null, errors: ['file too large for a flight plan'], warnings };
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== 'I' && lines[0] !== 'A') errors.push('line 1 must be "I" or "A"');
  const ver = /^(\d+)\s+Version$/i.exec(lines[1] ?? '');
  if (!ver) errors.push('line 2 must be "<n> Version"');
  else if (ver[1] !== '1100')
    errors.push(`unsupported .fms version ${ver[1]} (only 1100 is supported)`);
  if (errors.length) return { file: null, errors, warnings };

  const f: FmsFile = {
    cycle: null,
    adep: null,
    dep: null,
    depRwy: null,
    sid: null,
    sidTrans: null,
    ades: null,
    des: null,
    desRwy: null,
    star: null,
    starTrans: null,
    app: null,
    appTrans: null,
    waypoints: [],
  };
  const KEYS: Record<string, keyof FmsFile> = {
    CYCLE: 'cycle',
    ADEP: 'adep',
    DEP: 'dep',
    DEPRWY: 'depRwy',
    SID: 'sid',
    SIDTRANS: 'sidTrans',
    ADES: 'ades',
    DES: 'des',
    DESRWY: 'desRwy',
    STAR: 'star',
    STARTRANS: 'starTrans',
    APP: 'app',
    APPTRANS: 'appTrans',
  };
  let numEnr: number | null = null;
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!line) continue;
    const parts = line.split(/\s+/);
    const head = (parts[0] ?? '').toUpperCase();
    if (numEnr !== null && /^\d+$/.test(head)) {
      const wp = FmsWaypointSchema.safeParse({
        type: Number(parts[0]),
        ident: parts[1],
        via: parts[2],
        altFt: Number(parts[3]),
        lat: Number(parts[4]),
        lon: Number(parts[5]),
      });
      if (wp.success)
        f.waypoints.push({
          ...wp.data,
          ident: wp.data.ident.toUpperCase(),
          via: wp.data.via.toUpperCase(),
        });
      else errors.push(`line ${i + 1}: invalid waypoint`);
      continue;
    }
    if (head === 'NUMENR') {
      const n = Number(parts[1]);
      if (!Number.isInteger(n) || n < 1 || n > 500) errors.push(`line ${i + 1}: invalid NUMENR`);
      else numEnr = n;
      continue;
    }
    const key = KEYS[head];
    const val = parts[1];
    if (key && key !== 'waypoints') {
      if (!val || !/^[A-Za-z0-9-]{1,12}$/.test(val)) errors.push(`line ${i + 1}: invalid ${head}`);
      else (f as unknown as Record<string, string>)[key] = val.toUpperCase();
      continue;
    }
    warnings.push(`line ${i + 1}: unknown keyword ${head} ignored`);
  }
  if (numEnr === null) errors.push('missing NUMENR');
  else if (numEnr !== f.waypoints.length)
    warnings.push(`NUMENR says ${numEnr} but ${f.waypoints.length} waypoints were found`);
  if (f.cycle !== null && !/^\d{4}$/.test(f.cycle)) errors.push('CYCLE must be 4 digits');
  if (!f.adep && !f.dep) errors.push('missing ADEP/DEP');
  if (!f.ades && !f.des) errors.push('missing ADES/DES');
  if (f.waypoints.length < 2) errors.push('a flight plan needs at least two waypoints');
  return { file: errors.length ? null : f, errors, warnings };
}

export interface FmsWriteInput {
  cycle: string | null;
  departure: string;
  departureRunway: string | null;
  sid: ProcedureRef | null;
  destination: string;
  arrivalRunway: string | null;
  star: ProcedureRef | null;
  approach: ProcedureRef | null;
  waypoints: RouteWaypoint[];
}

const KIND_TO_TYPE = (w: RouteWaypoint): number => {
  if (w.kind === 'airport') return 1;
  if (w.kind === 'fix') return 11;
  if (w.kind === 'latlon') return 28;
  return w.navaidType === 'NDB' ? 2 : 3; // .fms has no DME code; VOR/DME is written as VOR
};

const rwy = (r: string): string => (r.startsWith('RW') ? r : `RW${r}`);

/** Serialize to X-Plane .fms v1100. */
export function writeFms(p: FmsWriteInput): string {
  // CYCLE is required by the format; "0000" marks an unknown cycle (never a guessed one).
  const out = ['I', '1100 Version', `CYCLE ${p.cycle ?? '0000'}`, `ADEP ${p.departure}`];
  if (p.departureRunway) out.push(`DEPRWY ${rwy(p.departureRunway)}`);
  if (p.sid) {
    out.push(`SID ${p.sid.ident}`);
    if (p.sid.transition) out.push(`SIDTRANS ${p.sid.transition}`);
  }
  out.push(`ADES ${p.destination}`);
  if (p.arrivalRunway && (p.star || p.approach)) out.push(`DESRWY ${rwy(p.arrivalRunway)}`);
  if (p.star) {
    out.push(`STAR ${p.star.ident}`);
    if (p.star.transition) out.push(`STARTRANS ${p.star.transition}`);
  }
  if (p.approach) {
    out.push(`APP ${p.approach.ident}`);
    if (p.approach.transition) out.push(`APPTRANS ${p.approach.transition}`);
  }
  out.push(`NUMENR ${p.waypoints.length}`);
  for (const w of p.waypoints) {
    const type = KIND_TO_TYPE(w);
    const via = w.via === 'DCT' ? 'DRCT' : w.via;
    out.push(
      `${type} ${w.ident} ${via} ${(w.altFt ?? 0).toFixed(6)} ${w.lat.toFixed(6)} ${w.lon.toFixed(6)}`,
    );
  }
  return out.join('\n') + '\n';
}

export interface FmsImport {
  plan: Pick<
    FlightPlan,
    | 'departure'
    | 'departureRunway'
    | 'sid'
    | 'destination'
    | 'arrivalRunway'
    | 'star'
    | 'approach'
    | 'waypoints'
    | 'routeText'
    | 'cycle'
  >;
  warnings: string[];
}

/** Waypoint positions in a file may come from another cycle: flag >1 nm mismatches against navdata. */
export function fmsToPlan(f: FmsFile, nav: RouteNavLookup | null): FmsImport {
  const warnings: string[] = [];
  const waypoints: RouteWaypoint[] = f.waypoints.map((w) => ({
    ident: w.ident,
    kind: TYPE_TO_KIND[w.type] ?? 'fix',
    region: null,
    navaidType: w.type === 2 ? 'NDB' : w.type === 3 ? 'VOR' : null,
    lat: w.lat,
    lon: w.lon,
    via: w.via === 'DRCT' ? 'DCT' : w.via,
    altFt: w.altFt > 0 ? w.altFt : null,
  }));
  if (nav) {
    for (const w of waypoints) {
      if (w.kind === 'latlon') continue;
      const [match] = nav.resolveWaypoint(w.ident, w, { maxNm: 50 });
      if (!match)
        warnings.push(
          `${w.ident}: not found in the installed navigation data near the file's position`,
        );
      else {
        const d = distanceNm(w, match);
        if (d > 1)
          warnings.push(`${w.ident}: file position differs from navdata by ${d.toFixed(1)} nm`);
        if (match.kind !== 'airport') w.region = match.region;
      }
    }
  }
  const stripRw = (r: string | null): string | null => (r ? r.replace(/^RW/, '') : null);
  const enroute = waypoints.filter((w) => w.via !== 'ADEP' && w.via !== 'ADES');
  const routeText = enroute
    .map((w, i) => {
      // An airway run is written once, as "<airway> <exit fix>".
      if (w.via !== 'DCT' && enroute[i + 1]?.via === w.via) return '';
      return `${w.via} ${w.ident}`;
    })
    .filter(Boolean)
    .join(' ');
  return {
    plan: {
      departure: f.adep ?? f.dep ?? '',
      departureRunway: stripRw(f.depRwy),
      sid: f.sid ? { ident: f.sid, transition: f.sidTrans } : null,
      destination: f.ades ?? f.des ?? '',
      arrivalRunway: stripRw(f.desRwy),
      star: f.star ? { ident: f.star, transition: f.starTrans } : null,
      approach: f.app ? { ident: f.app, transition: f.appTrans } : null,
      waypoints,
      routeText,
      cycle: f.cycle,
    },
    warnings,
  };
}
