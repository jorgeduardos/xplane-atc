import type { AirportNavMeta, AirwaySegment, Fix, Navaid, NavaidType } from '../types';
import { fields, num } from './common';

// earth_fix.dat (1200): lat lon ident terminal|ENRT region type [spoken name]
export function parseFixLine(line: string): Fix | null {
  const f = fields(line);
  if (f.length < 5) return null;
  const lat = num(f[0]);
  const lon = num(f[1]);
  const ident = f[2];
  const term = f[3];
  const region = f[4];
  if (lat === null || lon === null || !ident || !term || !region) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { ident, lat, lon, terminal: term === 'ENRT' ? null : term, region };
}

// earth_nav.dat (1200):
//   type lat lon elev_ft freq range aux ident terminal region [runway] name...
// Freq units: NDB kHz; VOR/LOC/ILS/DME 10 kHz.
const TYPES: Record<number, NavaidType> = {
  2: 'NDB',
  3: 'VOR',
  4: 'ILS',
  5: 'LOC',
  12: 'DME',
  13: 'DME',
};

export function parseNavLine(line: string): Navaid | null {
  const f = fields(line);
  const code = num(f[0]);
  if (code === null) return null;
  const type = TYPES[code];
  if (!type) return null; // markers, GS, FPAP, GLS, LTP: not imported yet
  const lat = num(f[1]);
  const lon = num(f[2]);
  const elev = num(f[3]);
  const freq = num(f[4]);
  const range = num(f[5]);
  const aux = num(f[6]);
  const ident = f[7];
  const terminal = f[8];
  const region = f[9];
  if (
    lat === null ||
    lon === null ||
    elev === null ||
    freq === null ||
    range === null ||
    aux === null
  )
    return null;
  if (!ident || !terminal || !region) return null;
  const hasRunway =
    code === 4 ||
    code === 5 ||
    (code === 12 && terminal !== 'ENRT' && /^\d{2}[LRC]?$/.test(f[10] ?? ''));
  const runway = hasRunway ? (f[10] ?? null) : null;
  const name = f.slice(hasRunway ? 11 : 10).join(' ');
  return {
    ident,
    type,
    lat,
    lon,
    elevationFt: elev,
    khz: type === 'NDB' ? freq : freq * 10,
    rangeNm: range,
    terminal: terminal === 'ENRT' ? null : terminal,
    region,
    name,
    aux,
    runway,
  };
}

// earth_awy.dat (1100): fix1 reg1 type1 fix2 reg2 type2 dir level base top name[-name...]
export function parseAwyLine(line: string): AirwaySegment[] {
  const f = fields(line);
  if (f.length < 11) return [];
  const [from, fromRegion, , to, toRegion, , dir, lvl, base, top, names] = f;
  const b = num(base);
  const t = num(top);
  if (!from || !fromRegion || !to || !toRegion || !names || b === null || t === null) return [];
  if (dir !== 'N' && dir !== 'F' && dir !== 'B') return [];
  const level = lvl === '2' ? 'high' : 'low';
  return names.split('-').map((name) => ({
    name,
    from,
    fromRegion,
    to,
    toRegion,
    direction: dir,
    level,
    baseFl: b,
    topFl: t,
  }));
}

// earth_aptmeta.dat (1210): ident region lat lon elev_ft <C|P> longest_rwy_ft <0|I> trans_alt trans_level
// Only fields with documented meaning are imported (columns 6 and 8 are skipped).
export function parseAptMetaLine(line: string): (AirportNavMeta & { ident: string }) | null {
  const f = fields(line);
  if (f.length < 10) return null;
  const ident = f[0];
  const region = f[1];
  const lat = num(f[2]);
  const lon = num(f[3]);
  const elev = num(f[4]);
  if (!ident || !region || lat === null || lon === null || elev === null) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const ta = num(f[8]);
  const tl = /^FL(\d+)$/.exec(f[9] ?? '');
  return {
    ident,
    region,
    lat,
    lon,
    elevationFt: elev,
    transitionAltFt: ta !== null && ta > 0 ? ta : null,
    transitionLevelFl: tl ? Number(tl[1]) : null,
  };
}
