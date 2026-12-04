import type { NormalizedTelemetry, XpdrMode } from '../../shared/telemetry';
import {
  formatSquawk,
  metersToFeet,
  mpsToKnots,
  normalizeDeg,
  pascalsToInHg,
  angleDiffDeg,
} from '../../shared/units';
import { DEFAULT_DATAREFS, type RawKey } from '../sim/datarefs';
import type { RawFrame, RawValue, SimSourceId } from '../sim/SimAdapter';

const REQUIRED_KEYS: readonly RawKey[] = DEFAULT_DATAREFS.filter((s) => s.required).map(
  (s) => s.key,
);

const XPDR_MODES: Record<number, XpdrMode> = {
  0: 'off',
  1: 'standby',
  2: 'on',
  3: 'alt',
  4: 'test',
  5: 'ground',
  6: 'ta',
  7: 'tara',
};
const HSI_SOURCES = { 0: 'nav1', 1: 'nav2', 2: 'gps1', 3: 'gps2' } as const;

/** Below this ground speed hpath (track) is noise; hold the last good value. */
const TRACK_MIN_GS_KT = 3;

export interface NormalizerOptions {
  staleAfterMs?: number;
}

export type NormalizeResult =
  { ok: true; telemetry: NormalizedTelemetry } | { ok: false; missing: RawKey[] };

/**
 * Converts merged raw frames (simulator units) into NormalizedTelemetry.
 * Stateful only for: sequence numbers and holding the last valid track.
 */
export class TelemetryNormalizer {
  private seq = 0;
  private lastTrackTrue: number | null = null;
  private readonly staleAfterMs: number;

  constructor(
    private readonly source: SimSourceId,
    opts: NormalizerOptions = {},
  ) {
    this.staleAfterMs = opts.staleAfterMs ?? 1500;
  }

  get staleThresholdMs(): number {
    return this.staleAfterMs;
  }

  normalize(frame: RawFrame, nowMonoMs: number = frame.monoMs): NormalizeResult {
    const v = frame.values;
    const missing = REQUIRED_KEYS.filter((k) => num(v[k]) === null);
    if (missing.length > 0) return { ok: false, missing };

    const n = (k: RawKey): number | null => num(v[k]);
    const req = (k: RawKey): number => n(k) as number; // checked above

    const gsKt = mpsToKnots(req('gsMps'));
    const headingTrueDeg = normalizeDeg(req('headingTrue'));
    const magVar = n('magVar');

    const hpath = n('trackTrue');
    if (hpath !== null && gsKt >= TRACK_MIN_GS_KT) this.lastTrackTrue = normalizeDeg(hpath);
    const trackTrueDeg = this.lastTrackTrue;
    // East-positive variation (aviation convention: mag = true − varEast).
    // Verified live: sim/flightmodel/position/magnetic_variation is negative for
    // east and is what the sim's own magnetic ground-track gauge uses. psi − mag_psi
    // differed from it by ~0.2°, so it is only a fallback.
    const headingMag = n('headingMag');
    const derivedVar =
      magVar !== null
        ? -magVar
        : headingMag !== null
          ? angleDiffDeg(headingTrueDeg, normalizeDeg(headingMag))
          : null;
    const trackMagDeg =
      trackTrueDeg !== null && derivedVar !== null ? normalizeDeg(trackTrueDeg - derivedVar) : null;

    const age = Math.max(0, nowMonoMs - frame.monoMs);
    const paused = req('paused') !== 0;
    const tas = n('tasMps');
    const qnh = n('qnhPa');
    const windMps = n('windMps');
    const audio = n('audioComSel');
    const hsi = n('hsiSource');
    const xpdrRaw = n('xpdrCode');
    const xpdrMode = n('xpdrMode');
    const nav1 = n('nav1_10kHz');
    const nav2 = n('nav2_10kHz');
    const gear = arr(v.gearDeploy);
    const numEngines = n('numEngines');
    const enginesAll = arr(v.enginesRunning);
    const engines =
      enginesAll && numEngines !== null ? enginesAll.slice(0, Math.max(0, numEngines)) : enginesAll;

    const telemetry: NormalizedTelemetry = {
      seq: this.seq++,
      source: this.source,
      t: {
        monoMs: frame.monoMs,
        epochMs: frame.epochMs,
        simZuluSec: n('zuluSec'),
        simLocalDateDays: n('localDateDays'),
      },
      quality: {
        ageMs: age,
        stale: !paused && age > this.staleAfterMs,
        missing: [],
        paused,
        simSpeed: req('simSpeed'),
        groundSpeedMultiplier: n('groundSpeedMult') ?? 1,
      },
      aircraft: {
        icaoType: str(v.acfIcao),
        tailNumber: str(v.acfTail),
        uiName: str(v.acfUiName),
      },
      position: {
        latDeg: req('lat'),
        lonDeg: req('lon'),
        altMslTrueFt: metersToFeet(req('elevationM')),
        altIndicatedFt: n('altIndicatedFt'),
        altPressureFt: n('altPressureFt'),
        altAglFt: metersToFeet(req('aglM')),
        vsFpm: n('vsFpm'),
      },
      attitude: { pitchDeg: n('pitch'), rollDeg: n('roll'), slipDeg: n('slip') },
      motion: {
        headingTrueDeg,
        headingMagDeg: headingMag !== null ? normalizeDeg(headingMag) : null,
        trackTrueDeg,
        trackMagDeg,
        magVarDeg: derivedVar,
        gsKt,
        iasKt: n('iasKt'),
        tasKt: tas !== null ? mpsToKnots(tas) : null,
      },
      state: {
        onGround: req('onGroundAny') !== 0,
        gearDownRatio: gear && gear.length > 0 ? Math.min(...gear) : null,
        enginesRunning: engines ? engines.map((e) => e !== 0) : [],
      },
      radios: {
        com1: {
          activeKhz: n('com1Khz'),
          standbyKhz: n('com1StbyKhz'),
          powered: bool(n('com1Power')),
        },
        com2: {
          activeKhz: n('com2Khz'),
          standbyKhz: n('com2StbyKhz'),
          powered: bool(n('com2Power')),
        },
        txSelect: audio === 6 ? 'com1' : audio === 7 ? 'com2' : 'unknown',
        nav1Khz: nav1 !== null ? nav1 * 10 : null,
        nav2Khz: nav2 !== null ? nav2 * 10 : null,
        xpdr: {
          code: xpdrRaw !== null ? formatSquawk(xpdrRaw) : null,
          mode: xpdrMode !== null ? (XPDR_MODES[xpdrMode] ?? 'unknown') : 'unknown',
        },
        altimeterInHg: n('baroInHg'),
      },
      nav: {
        hsiSource:
          hsi !== null && hsi in HSI_SOURCES ? HSI_SOURCES[hsi as 0 | 1 | 2 | 3] : 'unknown',
        gps: {
          activeWaypointId: str(v.gpsNavId),
          distNm: n('gpsDistNm'),
          bearingMagDeg: n('gpsBearingMag'),
          xtkDots: n('gpsHdefDots'),
        },
        cdiDots: n('cdiDots'),
        gsDots: n('gsDots'),
        obsMagDeg: n('obsMag'),
        autopilot: {
          engaged: bool(n('apOn')),
          lateralMode: n('apLatMode'),
          verticalMode: n('apVertMode'),
          selectedAltFt: n('apAltDialFt'),
          approachStatus: n('apApprStatus'),
          gsStatus: n('apGsStatus'),
        },
      },
      environment: {
        windDirTrueDeg: n('windDirTrue'),
        windKt: windMps !== null ? mpsToKnots(windMps) : null,
        surfaceWindDirTrueDeg: n('sfcWindDirTrue'),
        surfaceWindKt: n('sfcWindKt'),
        visibilitySm: n('visSm'),
        oatC: n('oatC'),
        qnhInHg: qnh !== null ? pascalsToInHg(qnh) : null,
      },
    };
    return { ok: true, telemetry };
  }
}

/** First finite number from a scalar or (indexed) array value. */
function num(value: RawValue | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    const f = value[0];
    return typeof f === 'number' && Number.isFinite(f) ? f : null;
  }
  return null;
}
function arr(value: RawValue | undefined): number[] | null {
  if (Array.isArray(value)) return value.filter((x) => Number.isFinite(x));
  if (typeof value === 'number' && Number.isFinite(value)) return [value];
  return null;
}
function str(value: RawValue | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
function bool(value: number | null): boolean | null {
  return value === null ? null : value !== 0;
}
