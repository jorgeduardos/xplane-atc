// X-Plane CIFP (ARINC 424 derived) per-airport procedure files, e.g.
//   APPCH:020,R,R14, ,SWANE,K4,P,C,E  F, ,010,TF, , , , , ,      ,    ,    ,1380,0070,+,01800,     ,     , ,   ,    ,   ,RW14,K4,P,G, ,A,J,S;
//   RWY:RW14 ,     ,      ,00005, ,IGLS,1,   ;N29161818,W094520353,0000;
//
// Field positions (0-based, after "KIND:") were verified against the installed
// KGLS/KDWH files (see tests/integration/installed-navdata.test.ts):
//   0 seq · 1 route type · 2 procedure · 3 transition · 4 fix · 5 fix region ·
//   6 fix section · 7 fix subsection · 8 waypoint description code (4 chars) ·
//   9 turn direction · 10 RNP · 11 path terminator · 12 turn dir valid ·
//   13 recommended navaid · 14 its region · 15–16 its section/subsection ·
//   17 arc radius · 18 theta · 19 rho · 20 magnetic course (tenths) ·
//   21 route/holding distance (tenths nm, or "T" + tenths min) · 22 altitude description ·
//   23 altitude 1 · 24 altitude 2 · 25 transition altitude · 26 speed description ·
//   27 speed limit · 28 vertical angle (hundredths of a degree) · 29 (unused) ·
//   30 center fix / reference fix · 31 its region · 32–33 its section/subsection

export type ProcedureKind = 'SID' | 'STAR' | 'APPCH';

export interface FixRoles {
  iaf: boolean;
  intermediate: boolean; // IF
  facf: boolean; // final approach course fix
  faf: boolean;
  map: boolean;
  holding: boolean;
}

export interface ProcedureLeg {
  seq: number;
  routeType: string;
  procedure: string;
  transition: string | null;
  fix: string | null;
  fixRegion: string | null;
  /** ARINC section+subsection of the fix, e.g. "PC" terminal wpt, "EA" enroute wpt, "D " VHF, "PG" runway. */
  fixClass: string | null;
  descCode: string;
  roles: FixRoles;
  turnDirection: 'L' | 'R' | null;
  pathTerminator: string;
  recommendedNavaid: string | null;
  arcRadiusNm: number | null;
  thetaDeg: number | null;
  rhoNm: number | null;
  courseDeg: number | null;
  courseIsTrue: boolean;
  distanceNm: number | null;
  timeMin: number | null;
  altitudeDescription: string | null;
  altitude1: Altitude | null;
  altitude2: Altitude | null;
  transitionAltFt: number | null;
  speedDescription: string | null;
  speedKt: number | null;
  verticalAngleDeg: number | null;
  centerFix: string | null;
}

export type Altitude = { ft: number } | { fl: number };

export interface CifpRunway {
  ident: string; // "RW14"
  thresholdElevationFt: number | null;
  localizer: string | null;
  lat: number;
  lon: number;
  displacedThresholdFt: number | null;
}

export interface CifpFile {
  airport: string;
  legs: { kind: ProcedureKind; leg: ProcedureLeg }[];
  runways: CifpRunway[];
  rejected: number;
}

const blank = (s: string | undefined): string | null => {
  const t = (s ?? '').trim();
  return t.length > 0 ? t : null;
};
const int = (s: string | undefined): number | null => {
  const t = blank(s);
  if (t === null) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

function parseAltitude(s: string | undefined): Altitude | null {
  const t = blank(s);
  if (t === null) return null;
  if (t.startsWith('FL')) {
    const n = Number(t.slice(2));
    return Number.isFinite(n) ? { fl: n } : null;
  }
  const n = Number(t);
  return Number.isFinite(n) ? { ft: n } : null;
}

export function parseRoles(desc: string): FixRoles {
  const c4 = desc[3] ?? ' ';
  return {
    iaf: c4 === 'A' || c4 === 'C' || c4 === 'D',
    intermediate: c4 === 'B',
    facf: c4 === 'I' || c4 === 'D',
    faf: c4 === 'F',
    map: c4 === 'M',
    holding: c4 === 'H' || c4 === 'C',
  };
}

export function parseLeg(fieldsCsv: string): ProcedureLeg | null {
  const f = fieldsCsv.replace(/;\s*$/, '').split(',');
  if (f.length < 29) return null;
  const seq = int(f[0]);
  const routeType = blank(f[1]);
  const procedure = blank(f[2]);
  const pt = blank(f[11]);
  if (seq === null || !routeType || !procedure || !pt) return null;
  const courseRaw = blank(f[20]);
  const courseIsTrue = courseRaw?.endsWith('T') ?? false;
  const courseNum = courseRaw ? Number(courseRaw.replace('T', '')) : NaN;
  const distRaw = blank(f[21]);
  const isTime = distRaw?.startsWith('T') ?? false;
  const distNum = distRaw ? Number(distRaw.replace('T', '')) : NaN;
  const va = int(f[28]);
  const td = blank(f[9]);
  const sec = blank(f[6]);
  const sub = (f[7] ?? ' ').trim();
  return {
    seq,
    routeType,
    procedure,
    transition: blank(f[3]),
    fix: blank(f[4]),
    fixRegion: blank(f[5]),
    fixClass: sec ? `${sec}${sub || ' '}` : null,
    descCode: (f[8] ?? '').padEnd(4, ' '),
    roles: parseRoles((f[8] ?? '').padEnd(4, ' ')),
    turnDirection: td === 'L' || td === 'R' ? td : null,
    pathTerminator: pt,
    recommendedNavaid: blank(f[13]),
    arcRadiusNm: tenthsOrThousandths(f[17]),
    thetaDeg: tenths(f[18]),
    rhoNm: tenths(f[19]),
    courseDeg: Number.isFinite(courseNum) ? courseNum / 10 : null,
    courseIsTrue,
    distanceNm: !isTime && Number.isFinite(distNum) ? distNum / 10 : null,
    timeMin: isTime && Number.isFinite(distNum) ? distNum / 10 : null,
    altitudeDescription: blank(f[22]),
    altitude1: parseAltitude(f[23]),
    altitude2: parseAltitude(f[24]),
    transitionAltFt: int(f[25]),
    speedDescription: blank(f[26]),
    speedKt: int(f[27]),
    verticalAngleDeg: va !== null ? va / 100 : null,
    centerFix: blank(f[30]),
  };
}

function tenths(s: string | undefined): number | null {
  const n = int(s);
  return n === null ? null : n / 10;
}
// ARINC arc radius is in thousandths of nm (6 digits).
function tenthsOrThousandths(s: string | undefined): number | null {
  const n = int(s);
  return n === null ? null : n / 1000;
}

/** "N29161818" → 29°16'18.18" ; "W094520353" → -94°52'03.53" */
export function parseArincCoord(s: string): number | null {
  const m = /^([NSEW])(\d{2,3})(\d{2})(\d{2})(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const v = Number(m[2]) + Number(m[3]) / 60 + (Number(m[4]) + Number(m[5]) / 100) / 3600;
  return m[1] === 'S' || m[1] === 'W' ? -v : v;
}

function parseRunwayRecord(body: string): CifpRunway | null {
  const [main, latS, lonS, dispS] = body
    .replace(/;\s*$/, '')
    .split(';')
    .flatMap((part, i) => (i === 0 ? [part] : part.split(',')));
  if (!main || !latS || !lonS) return null;
  const f = main.split(',');
  const ident = blank(f[0]);
  const lat = parseArincCoord(latS);
  const lon = parseArincCoord(lonS);
  if (!ident || lat === null || lon === null) return null;
  return {
    ident,
    thresholdElevationFt: int(f[3]),
    localizer: blank(f[5]),
    lat,
    lon,
    displacedThresholdFt: int(dispS),
  };
}

export function parseCifp(airport: string, text: string): CifpFile {
  const legs: CifpFile['legs'] = [];
  const runways: CifpRunway[] = [];
  let rejected = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const kind = line.slice(0, colon);
    const body = line.slice(colon + 1);
    if (kind === 'SID' || kind === 'STAR' || kind === 'APPCH') {
      const leg = parseLeg(body);
      if (leg) legs.push({ kind, leg });
      else rejected++;
    } else if (kind === 'RWY') {
      const r = parseRunwayRecord(body);
      if (r) runways.push(r);
      else rejected++;
    }
  }
  return { airport, legs, runways, rejected };
}

// ---- procedure assembly ----------------------------------------------------

export interface Procedure {
  kind: ProcedureKind;
  ident: string;
  /** Human-readable name for approaches (e.g. "RNAV (GPS) RWY 14"); ident otherwise. */
  name: string;
  runway: string | null;
  /** Legs keyed by "routeType|transition" in published order. */
  segments: { routeType: string; transition: string | null; legs: ProcedureLeg[] }[];
}

export function assembleProcedures(file: CifpFile): Procedure[] {
  const map = new Map<string, Procedure>();
  for (const { kind, leg } of file.legs) {
    const key = `${kind}|${leg.procedure}`;
    let p = map.get(key);
    if (!p) {
      p = {
        kind,
        ident: leg.procedure,
        name: kind === 'APPCH' ? approachName(leg.procedure) : leg.procedure,
        runway: kind === 'APPCH' ? approachRunway(leg.procedure) : null,
        segments: [],
      };
      map.set(key, p);
    }
    let seg = p.segments.find(
      (s) => s.routeType === leg.routeType && s.transition === leg.transition,
    );
    if (!seg) {
      seg = { routeType: leg.routeType, transition: leg.transition, legs: [] };
      p.segments.push(seg);
    }
    seg.legs.push(leg);
  }
  for (const p of map.values()) for (const s of p.segments) s.legs.sort((a, b) => a.seq - b.seq);
  return [...map.values()];
}

/** Approach transitions (route type "A") and the final segment (other route types). */
export function approachParts(p: Procedure): {
  transitions: { name: string; legs: ProcedureLeg[] }[];
  final: ProcedureLeg[];
  missed: ProcedureLeg[];
} {
  const transitions = p.segments
    .filter((s) => s.routeType === 'A' && s.transition)
    .map((s) => ({ name: s.transition as string, legs: s.legs }));
  const finalSeg = p.segments.find((s) => s.routeType !== 'A');
  const legs = finalSeg?.legs ?? [];
  const mapIdx = legs.findIndex((l) => l.roles.map);
  return {
    transitions,
    final: mapIdx >= 0 ? legs.slice(0, mapIdx + 1) : legs,
    missed: mapIdx >= 0 ? legs.slice(mapIdx + 1) : [],
  };
}

// ARINC approach ident prefixes (route type letters). Unknown prefixes fall back to the raw ident.
const APPROACH_TYPES: Record<string, string> = {
  I: 'ILS',
  L: 'LOC',
  B: 'LOC BC',
  R: 'RNAV (GPS)',
  H: 'RNAV (RNP)',
  P: 'GPS',
  D: 'VOR/DME',
  V: 'VOR',
  S: 'VOR',
  N: 'NDB',
  Q: 'NDB/DME',
  X: 'LDA',
  U: 'SDF',
  T: 'TACAN',
};

// Circling-only approaches: "VORA" → "VOR-A", "RNVB" → "RNAV (GPS)-B".
const CIRCLING: Record<string, string> = {
  VOR: 'VOR',
  VDM: 'VOR/DME',
  RNV: 'RNAV (GPS)',
  NDB: 'NDB',
  NDM: 'NDB/DME',
  GPS: 'GPS',
  LDA: 'LDA',
  LOC: 'LOC',
  TCN: 'TACAN',
};

export function approachName(ident: string): string {
  const circ = /^([A-Z]{3})([A-Z])$/.exec(ident);
  if (circ && CIRCLING[circ[1] as string]) return `${CIRCLING[circ[1] as string]}-${circ[2]}`;
  const m = /^([A-Z])(\d{2}[LRC]?)?-?([A-Z])?$/.exec(ident);
  if (!m) return ident;
  const type = APPROACH_TYPES[m[1] as string];
  if (!type) return ident;
  const variant = m[3] ? ` ${m[3]}` : '';
  return m[2] ? `${type}${variant} RWY ${m[2]}` : `${type}${variant}`;
}

export function approachRunway(ident: string): string | null {
  const m = /^[A-Z](\d{2}[LRC]?)/.exec(ident);
  return m ? (m[1] ?? null) : null;
}

export function altitudeFt(a: Altitude | null): number | null {
  if (!a) return null;
  return 'ft' in a ? a.ft : a.fl * 100;
}
