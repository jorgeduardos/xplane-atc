import type { AtcFacility, AtcPolygon, FacilityRole } from '../types';
import { fields, num, tenKhzToKhz } from './common';

// X-Plane ATC facility file (atc.dat, "1000 ATCFILE"):
//   CONTROLLER / NAME / FACILITY_ID / ROLE ctr|tracon|twr / ICAO / CLASS /
//   TRANSITION_ALT / FREQ <10 kHz units> / CHAN <kHz> /
//   AIRSPACE_POLYGON_BEGIN <floor_ft> <ceiling_ft> / POINT lat lon ... / AIRSPACE_POLYGON_END /
//   CONTROLLER_END

const ROLES = new Set<FacilityRole>(['ctr', 'tracon', 'twr']);

export class AtcDatParser {
  private cur:
    | (Partial<AtcFacility> & { freqs: Set<number>; chans: Set<number>; polys: AtcPolygon[] })
    | null = null;
  private poly: AtcPolygon | null = null;
  rejected = 0;
  private seq = 0;

  constructor(private readonly onFacility: (f: AtcFacility) => void) {}

  line(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    const f = fields(line);
    const key = f[0];
    switch (key) {
      case 'CONTROLLER':
        this.cur = { freqs: new Set(), chans: new Set(), polys: [] };
        return;
      case 'CONTROLLER_END':
        this.flush();
        return;
    }
    const c = this.cur;
    if (!c) return;
    const rest = f.slice(1).join(' ');
    switch (key) {
      case 'NAME':
        c.name = rest;
        break;
      case 'FACILITY_ID':
        c.facilityId = rest;
        break;
      case 'ROLE':
        if (ROLES.has(rest as FacilityRole)) c.role = rest as FacilityRole;
        break;
      case 'ICAO':
        c.airportIcao = rest;
        break;
      case 'CLASS':
        c.airspaceClass = rest;
        break;
      case 'TRANSITION_ALT':
        c.transitionAltFt = num(f[1]);
        break;
      case 'FREQ': {
        const v = num(f[1]);
        if (v !== null) c.freqs.add(v >= 100_000 ? v : tenKhzToKhz(v));
        break;
      }
      case 'CHAN': {
        const v = num(f[1]);
        if (v !== null && v >= 100_000) c.chans.add(v);
        break;
      }
      case 'AIRSPACE_POLYGON_BEGIN': {
        const floor = num(f[1]);
        const ceil = num(f[2]);
        this.poly =
          floor !== null && ceil !== null ? { floorFt: floor, ceilingFt: ceil, ring: [] } : null;
        break;
      }
      case 'POINT': {
        const lat = num(f[1]);
        const lon = num(f[2]);
        if (this.poly && lat !== null && lon !== null) this.poly.ring.push({ lat, lon });
        break;
      }
      case 'AIRSPACE_POLYGON_END':
        if (this.poly && this.poly.ring.length >= 3) c.polys.push(this.poly);
        this.poly = null;
        break;
    }
  }

  private flush(): void {
    const c = this.cur;
    this.cur = null;
    this.poly = null;
    if (!c || !c.name || !c.facilityId || !c.role) {
      this.rejected++;
      return;
    }
    // CHAN gives exact kHz (e.g. 8.33 kHz channels like 126.705); FREQ is truncated
    // to 10 kHz. A FREQ-derived value within 10 kHz of a CHAN is the same channel.
    const chans = [...c.chans];
    const fromFreq = [...c.freqs].filter((k) => !chans.some((ch) => Math.abs(ch - k) < 10));
    const freqs = [...new Set([...fromFreq, ...chans])].sort((a, b) => a - b);
    this.onFacility({
      id: `${c.facilityId}:${c.role}:${this.seq++}`,
      name: c.name,
      facilityId: c.facilityId,
      role: c.role,
      airportIcao: c.airportIcao ?? null,
      airspaceClass: c.airspaceClass ?? null,
      transitionAltFt: c.transitionAltFt ?? null,
      frequenciesKhz: freqs,
      polygons: c.polys,
    });
  }
}
