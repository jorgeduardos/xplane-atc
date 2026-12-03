import { distanceNm } from '../../../src/core/geo/geo';
import type { RouteNavLookup } from '../../../src/core/flightplan/types';

// Synthetic navdata (invented ZZ*/QQ* idents, open South Atlantic). Not real data.
type P = { ident: string; region: string; lat: number; lon: number; kind: 'fix' | 'navaid' };
const POINTS: P[] = [
  { ident: 'ZZA', region: 'ZZ', lat: -30.0, lon: -20.5, kind: 'navaid' },
  { ident: 'QQONE', region: 'ZZ', lat: -30.0, lon: -21.0, kind: 'fix' },
  { ident: 'QQTWO', region: 'ZZ', lat: -30.0, lon: -21.5, kind: 'fix' },
  { ident: 'QQTRE', region: 'ZZ', lat: -30.0, lon: -22.0, kind: 'fix' },
  // duplicate ident far away (other region)
  { ident: 'QQTWO', region: 'YY', lat: 10.0, lon: 10.0, kind: 'fix' },
  { ident: 'QQFAR', region: 'ZZ', lat: -10.0, lon: -21.0, kind: 'fix' },
];
const AIRPORTS = [
  { icao: 'ZZAA', lat: -30.0, lon: -20.0 },
  { icao: 'ZZBB', lat: -30.0, lon: -22.5 },
];
const AIRWAYS: Record<
  string,
  { from: string; fromRegion: string; to: string; toRegion: string; direction: string }[]
> = {
  Q1: [
    { from: 'ZZA', fromRegion: 'ZZ', to: 'QQONE', toRegion: 'ZZ', direction: 'N' },
    { from: 'QQONE', fromRegion: 'ZZ', to: 'QQTWO', toRegion: 'ZZ', direction: 'N' },
    { from: 'QQTWO', fromRegion: 'ZZ', to: 'QQTRE', toRegion: 'ZZ', direction: 'N' },
  ],
  // one-way westbound only
  Q2: [{ from: 'QQONE', fromRegion: 'ZZ', to: 'QQTWO', toRegion: 'ZZ', direction: 'F' }],
};

export const fakeNav: RouteNavLookup = {
  resolveWaypoint(ident, near, opts = {}) {
    const max = opts.maxNm ?? Infinity;
    const pts = POINTS.filter((p) => p.ident === ident.toUpperCase()).map((p) =>
      p.kind === 'navaid'
        ? { ...p, kind: 'navaid' as const, navaidType: 'VOR' }
        : { ...p, kind: 'fix' as const },
    );
    const apts = AIRPORTS.filter((a) => a.icao === ident.toUpperCase()).map((a) => ({
      kind: 'airport' as const,
      ident: a.icao,
      lat: a.lat,
      lon: a.lon,
    }));
    return [...pts, ...apts]
      .filter((w) => distanceNm(near, w) <= max)
      .sort((a, b) => distanceNm(near, a) - distanceNm(near, b));
  },
  airwaySegments: (name) => AIRWAYS[name.toUpperCase()] ?? [],
  airport: (ident) => AIRPORTS.find((a) => a.icao === ident.toUpperCase()) ?? null,
};
