import type { Airspace, AltitudeLimit } from '../types';

// OpenAir subset used by X-Plane's airspace.txt: AC, AN, AL, AH, DP only
// (verified: the file contains no arcs/circles). Unsupported commands are
// counted, never guessed.

export class OpenAirParser {
  private cur: Omit<Airspace, 'id'> | null = null;
  private seq = 0;
  rejected = 0;
  unsupported = 0;

  constructor(private readonly onAirspace: (a: Airspace) => void) {}

  line(raw: string): void {
    const line = raw.trim();
    if (!line || line.startsWith('*')) return;
    const cmd = line.slice(0, 2);
    const arg = line.slice(2).trim();
    switch (cmd) {
      case 'AC':
        this.flush();
        this.cur = {
          cls: arg,
          name: '',
          floor: { kind: 'sfc' },
          ceiling: { kind: 'unl' },
          ring: [],
        };
        return;
      case 'AN':
        if (this.cur) this.cur.name = arg;
        return;
      case 'AL':
        if (this.cur) this.cur.floor = parseAltitude(arg);
        return;
      case 'AH':
        if (this.cur) this.cur.ceiling = parseAltitude(arg);
        return;
      case 'DP': {
        const p = parseCoord(arg);
        if (this.cur && p) this.cur.ring.push(p);
        else if (this.cur) this.rejected++;
        return;
      }
      default:
        this.unsupported++;
    }
  }

  end(): void {
    this.flush();
  }

  private flush(): void {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    if (c.ring.length < 3) {
      this.rejected++;
      return;
    }
    this.onAirspace({ id: this.seq++, ...c });
  }
}

export function parseAltitude(s: string): AltitudeLimit {
  const t = s.trim().toUpperCase();
  if (t === 'GND' || t === 'SFC' || t === '0') return { kind: 'sfc' };
  if (t === 'UNL' || t === 'UNLIM' || t === 'UNLIMITED') return { kind: 'unl' };
  let m = /^FL\s*(\d+)$/.exec(t);
  if (m) return { kind: 'fl', fl: Number(m[1]) };
  m = /^(\d+)\s*(FT)?\s*(MSL|AMSL)?$/.exec(t);
  if (m) return { kind: 'msl', ft: Number(m[1]) };
  m = /^(\d+)\s*(FT)?\s*(AGL|AGND|GND)$/.exec(t);
  if (m) return { kind: 'agl', ft: Number(m[1]) };
  return { kind: 'unknown', raw: s };
}

/** "30:01:00 N 095:09:59 W" → decimal degrees. */
export function parseCoord(s: string): { lat: number; lon: number } | null {
  const m =
    /^(\d+):(\d+)(?::(\d+(?:\.\d+)?))?\s*([NS])\s+(\d+):(\d+)(?::(\d+(?:\.\d+)?))?\s*([EW])$/.exec(
      s.trim(),
    );
  if (!m) return null;
  const lat =
    (Number(m[1]) + Number(m[2]) / 60 + Number(m[3] ?? 0) / 3600) * (m[4] === 'S' ? -1 : 1);
  const lon =
    (Number(m[5]) + Number(m[6]) / 60 + Number(m[7] ?? 0) / 3600) * (m[8] === 'W' ? -1 : 1);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** Altitude limit → feet MSL for comparisons; AGL needs ground elevation. null if unknown. */
export function limitToFtMsl(l: AltitudeLimit, groundFt: number | null): number | null {
  switch (l.kind) {
    case 'sfc':
      return groundFt ?? 0;
    case 'msl':
      return l.ft;
    case 'agl':
      return groundFt === null ? null : groundFt + l.ft;
    case 'fl':
      return l.fl * 100; // pressure altitude; approximation documented in ATC_ENGINE
    case 'unl':
      return Infinity;
    case 'unknown':
      return null;
  }
}
