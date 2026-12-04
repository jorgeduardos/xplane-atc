import { bearingTrueDeg, destination, distanceNm, type LatLon } from '../../src/core/geo/geo';
import type { NormalizedTelemetry } from '../../src/shared/telemetry';

// Synthetic telemetry generator for flight-state tests: flies straight
// great-circle segments at constant speed with linear altitude change.
// Produces NormalizedTelemetry frames at `hz`. Not a flight model.

export interface GenSegment {
  /** Fly to this point (or hold position when omitted). */
  to?: LatLon;
  /** Duration when holding position or turning in place. */
  durationS?: number;
  gsKt: number;
  /** Target altitude reached at the end of the segment (MSL ft). */
  altFt: number;
  onGround?: boolean;
  /** Heading to face while stationary (true). */
  headingTrueDeg?: number;
  paused?: boolean;
  stale?: boolean;
  com1Khz?: number;
  xpdrCode?: string;
  xpdrMode?: NormalizedTelemetry['radios']['xpdr']['mode'];
}

export interface GenStart {
  pos: LatLon;
  altFt: number;
  groundElevFt: number;
  headingTrueDeg: number;
  com1Khz?: number;
}

export function generateFlight(
  start: GenStart,
  segments: GenSegment[],
  hz = 5,
): NormalizedTelemetry[] {
  const out: NormalizedTelemetry[] = [];
  const dt = 1 / hz;
  let pos = start.pos;
  let alt = start.altFt;
  let hdg = start.headingTrueDeg;
  let mono = 0;
  let seq = 0;
  let com1 = start.com1Khz ?? 118000;
  let code = '1200';
  let mode: NormalizedTelemetry['radios']['xpdr']['mode'] = 'standby';
  for (const seg of segments) {
    com1 = seg.com1Khz ?? com1;
    code = seg.xpdrCode ?? code;
    mode = seg.xpdrMode ?? mode;
    const dist = seg.to ? distanceNm(pos, seg.to) : 0;
    const durS = seg.to ? (seg.gsKt > 0 ? (dist / seg.gsKt) * 3600 : 0) : (seg.durationS ?? 0);
    const steps = Math.max(1, Math.round(durS * hz));
    const alt0 = alt;
    const vs = durS > 0 ? ((seg.altFt - alt0) / durS) * 60 : 0;
    if (seg.to) hdg = bearingTrueDeg(pos, seg.to);
    else if (seg.headingTrueDeg !== undefined) hdg = seg.headingTrueDeg;
    for (let i = 1; i <= steps; i++) {
      if (seg.to) {
        hdg = bearingTrueDeg(pos, seg.to);
        pos = destination(pos, hdg, (seg.gsKt * dt) / 3600);
      }
      alt = alt0 + ((seg.altFt - alt0) * i) / steps;
      mono += dt * 1000;
      out.push(
        frame({
          seq: seq++,
          mono,
          pos,
          alt,
          agl: seg.onGround ? 0 : Math.max(0, alt - start.groundElevFt),
          vs: seg.onGround ? 0 : vs,
          hdg,
          gs: seg.gsKt,
          onGround: seg.onGround ?? false,
          paused: seg.paused ?? false,
          stale: seg.stale ?? false,
          com1,
          code,
          mode,
        }),
      );
    }
  }
  return out;
}

interface F {
  seq: number;
  mono: number;
  pos: LatLon;
  alt: number;
  agl: number;
  vs: number;
  hdg: number;
  gs: number;
  onGround: boolean;
  paused: boolean;
  stale: boolean;
  com1: number;
  code: string;
  mode: NormalizedTelemetry['radios']['xpdr']['mode'];
}

export function frame(f: F): NormalizedTelemetry {
  return {
    seq: f.seq,
    source: 'mock',
    t: {
      monoMs: f.mono,
      epochMs: 1_700_000_000_000 + f.mono,
      simZuluSec: null,
      simLocalDateDays: null,
    },
    quality: {
      ageMs: 0,
      stale: f.stale,
      missing: [],
      paused: f.paused,
      simSpeed: 1,
      groundSpeedMultiplier: 1,
    },
    aircraft: { icaoType: 'TEST', tailNumber: 'TEST', uiName: 'synthetic' },
    position: {
      latDeg: f.pos.lat,
      lonDeg: f.pos.lon,
      altMslTrueFt: f.alt,
      altIndicatedFt: f.alt,
      altPressureFt: f.alt,
      altAglFt: f.agl,
      vsFpm: f.vs,
    },
    attitude: { pitchDeg: 0, rollDeg: 0, slipDeg: 0 },
    motion: {
      headingTrueDeg: f.hdg,
      headingMagDeg: null,
      trackTrueDeg: f.hdg,
      trackMagDeg: null,
      magVarDeg: null,
      gsKt: f.gs,
      iasKt: f.gs,
      tasKt: f.gs,
    },
    state: { onGround: f.onGround, gearDownRatio: 1, enginesRunning: [true] },
    radios: {
      com1: { activeKhz: f.com1, standbyKhz: null, powered: true },
      com2: { activeKhz: null, standbyKhz: null, powered: true },
      txSelect: 'com1',
      nav1Khz: null,
      nav2Khz: null,
      xpdr: { code: f.code, mode: f.mode },
      altimeterInHg: null,
    },
    nav: {
      hsiSource: 'gps1',
      gps: { activeWaypointId: null, distNm: null, bearingMagDeg: null, xtkDots: null },
      cdiDots: null,
      gsDots: null,
      obsMagDeg: null,
      autopilot: {
        engaged: null,
        lateralMode: null,
        verticalMode: null,
        selectedAltFt: null,
        approachStatus: null,
        gsStatus: null,
      },
    },
    environment: {
      windDirTrueDeg: null,
      windKt: null,
      surfaceWindDirTrueDeg: null,
      surfaceWindKt: null,
      visibilitySm: null,
      oatC: null,
      qnhInHg: null,
    },
  };
}
