import { bearingTrueDeg, distanceNm } from '../../geo/geo';
import type { Airport, AirportFrequency, FrequencyKind, NavSource, Runway } from '../types';
import { fields, num, tenKhzToKhz } from './common';

// apt.dat (X-Plane 1200 format) incremental parser. Only rows needed by ATC:
//   1/16/17 airport header, 100 land runway, 1302 metadata,
//   1050-1056 frequencies (kHz), 50-56 legacy frequencies (10 kHz units).

export interface AptRecord {
  airport: Airport;
  runways: Runway[];
  frequencies: AirportFrequency[];
}

const FREQ_KINDS: Record<number, FrequencyKind> = {
  0: 'atis',
  1: 'unicom',
  2: 'delivery',
  3: 'ground',
  4: 'tower',
  5: 'approach',
  6: 'departure',
};

interface Pending {
  type: Airport['type'];
  icao: string;
  name: string;
  elevationFt: number;
  meta: Map<string, string>;
  runways: Runway[];
  frequencies: AirportFrequency[];
}

export class AptDatParser {
  private cur: Pending | null = null;
  rejected = 0;

  constructor(
    private readonly onAirport: (r: AptRecord) => void,
    private readonly source: NavSource = 'xp:apt.dat',
  ) {}

  line(raw: string): void {
    const line = raw.trimEnd();
    if (line.length === 0) return;
    const sp = line.indexOf(' ');
    const code = Number(sp < 0 ? line : line.slice(0, sp));
    if (!Number.isInteger(code)) return;

    if (code === 1 || code === 16 || code === 17) {
      this.flush();
      const f = fields(line);
      const elev = num(f[1]);
      const icao = f[4];
      if (elev === null || !icao) {
        this.rejected++;
        return;
      }
      this.cur = {
        type: code === 1 ? 'land' : code === 16 ? 'sea' : 'heliport',
        icao,
        name: f.slice(5).join(' '),
        elevationFt: elev,
        meta: new Map(),
        runways: [],
        frequencies: [],
      };
      return;
    }
    if (code === 99) {
      this.flush();
      return;
    }
    const cur = this.cur;
    if (!cur) return;

    if (code === 100) {
      const r = parseRunway(cur.icao, fields(line));
      if (r) cur.runways.push(r);
      else this.rejected++;
    } else if (code === 1302) {
      const f = fields(line);
      if (f[1]) cur.meta.set(f[1], f.slice(2).join(' '));
    } else if (code >= 1050 && code <= 1056) {
      const f = fields(line);
      const khz = num(f[1]);
      const kind = FREQ_KINDS[code - 1050];
      if (khz !== null && kind)
        cur.frequencies.push({ airport: cur.icao, kind, khz, name: f.slice(2).join(' ') });
    } else if (code >= 50 && code <= 56) {
      const f = fields(line);
      const v = num(f[1]);
      const kind = FREQ_KINDS[code - 50];
      // Legacy rows are only used when the airport has no 1050-series rows (see flush).
      if (v !== null && kind)
        cur.frequencies.push({
          airport: cur.icao,
          kind,
          khz: -tenKhzToKhz(v),
          name: f.slice(2).join(' '),
        });
    }
  }

  end(): void {
    this.flush();
  }

  private flush(): void {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    const lat = num(c.meta.get('datum_lat'));
    const lon = num(c.meta.get('datum_lon'));
    let pos: { lat: number; lon: number } | null =
      lat !== null && lon !== null && (lat !== 0 || lon !== 0) ? { lat, lon } : null;
    if (!pos && c.runways.length > 0) {
      const pts = c.runways.flatMap((r) => r.ends);
      pos = {
        lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length,
        lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length,
      };
    }
    if (!pos) return; // no usable position (e.g. heliport without metadata): skip

    const modern = c.frequencies.filter((f) => f.khz > 0);
    const freqs = modern.length > 0 ? modern : c.frequencies.map((f) => ({ ...f, khz: -f.khz }));
    const ta = num(c.meta.get('transition_alt'));
    this.onAirport({
      airport: {
        icao: c.icao,
        name: c.name,
        elevationFt: c.elevationFt,
        lat: pos.lat,
        lon: pos.lon,
        icaoCode: c.meta.get('icao_code') ?? null,
        faaCode: c.meta.get('faa_code') ?? null,
        regionCode: c.meta.get('region_code') ?? null,
        transitionAltFt: ta,
        type: c.type,
        source: this.source,
      },
      runways: c.runways,
      frequencies: freqs,
    });
  }
}

/**
 * Row 100: width surface shoulder smoothness centerline_lights edge_lights distance_signs
 * then per end (9 fields): ident lat lon displaced_m blastpad_m markings appr_lights tdz reil
 */
function parseRunway(airport: string, f: string[]): Runway | null {
  const width = num(f[1]);
  const surface = num(f[2]);
  const e1 = endAt(f, 8);
  const e2 = endAt(f, 17);
  if (width === null || surface === null || !e1 || !e2) return null;
  return {
    airport,
    widthM: width,
    surface,
    lengthM: distanceNm(e1, e2) * 1852,
    ends: [
      { ...e1, headingTrueDeg: bearingTrueDeg(e1, e2) },
      { ...e2, headingTrueDeg: bearingTrueDeg(e2, e1) },
    ],
  };
}

function endAt(
  f: string[],
  i: number,
): { ident: string; lat: number; lon: number; displacedThresholdM: number } | null {
  const ident = f[i];
  const lat = num(f[i + 1]);
  const lon = num(f[i + 2]);
  const disp = num(f[i + 3]) ?? 0;
  if (!ident || lat === null || lon === null) return null;
  return { ident, lat, lon, displacedThresholdM: disp };
}
