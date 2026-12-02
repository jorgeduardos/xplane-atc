import { describe, expect, it } from 'vitest';
import { TelemetryNormalizer } from '../../src/core/telemetry/normalizer';
import { NormalizedTelemetrySchema } from '../../src/shared/telemetry';
import { decodeDataString } from '../../src/core/sim/xplane/protocol';
import type { RawFrame } from '../../src/core/sim/SimAdapter';

const base: RawFrame['values'] = {
  lat: 30.07,
  lon: -95.55,
  elevationM: 1000,
  aglM: 953.6,
  headingTrue: 172,
  headingMag: 170,
  trackTrue: 175,
  gsMps: 51.4444,
  onGroundAny: 0,
  paused: 0,
  simSpeed: 1,
  zuluSec: 54000,
  tasMps: 56.59,
  qnhPa: 101325,
  xpdrCode: 4521,
  xpdrMode: 3,
  nav1_10kHz: 11030,
  audioComSel: 6,
  com1Khz: 118400,
  hsiSource: 2,
  gearDeploy: [1, 1, 0.5],
  enginesRunning: [1, 0, 0, 0],
  numEngines: 1,
  windDirTrue: 160,
  windMps: 10.2889,
  magVar: -2,
  acfIcao: 'PA28-161',
};
const frame = (values: RawFrame['values'], monoMs = 1000): RawFrame => ({
  monoMs,
  epochMs: 0,
  values,
});

describe('TelemetryNormalizer', () => {
  it('converts simulator units into the normalized schema', () => {
    const r = new TelemetryNormalizer('mock').normalize(frame(base));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = r.telemetry;
    expect(() => NormalizedTelemetrySchema.parse(t)).not.toThrow();
    expect(t.position.altMslTrueFt).toBeCloseTo(3280.84, 1);
    expect(t.motion.gsKt).toBeCloseTo(100, 1);
    expect(t.motion.tasKt).toBeCloseTo(110, 0);
    expect(t.environment.qnhInHg).toBeCloseTo(29.92, 2);
    expect(t.radios.xpdr).toEqual({ code: '4521', mode: 'alt' });
    expect(t.radios.nav1Khz).toBe(110300);
    expect(t.radios.txSelect).toBe('com1');
    expect(t.nav.hsiSource).toBe('gps1');
    expect(t.state.gearDownRatio).toBe(0.5);
    expect(t.state.enginesRunning).toEqual([true]);
    expect(t.environment.windDirTrueDeg).toBe(160);
    expect(t.environment.windKt).toBeCloseTo(20, 2);
    expect(t.aircraft.icaoType).toBe('PA28-161');
  });

  it('uses magnetic_variation with the sim sign convention (negative = east)', () => {
    // Live values near KDWH: magnetic_variation −1.84 ⇒ 1.84°E.
    const r = new TelemetryNormalizer('mock').normalize(frame({ ...base, magVar: -1.84 }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.telemetry.motion.magVarDeg).toBeCloseTo(1.84, 5);
    expect(r.telemetry.motion.trackMagDeg).toBeCloseTo(173.16, 5);
  });

  it('falls back to psi − mag_psi when magnetic_variation is unavailable', () => {
    const { magVar: _m, ...noVar } = base;
    const r = new TelemetryNormalizer('mock').normalize(frame(noVar));
    if (!r.ok) throw new Error('expected ok');
    expect(r.telemetry.motion.magVarDeg).toBeCloseTo(2, 5);
  });

  it('reports null (not zero) for values the sim does not provide', () => {
    const { xpdrCode: _x, com1Khz: _c, ...partial } = base;
    const r = new TelemetryNormalizer('mock').normalize(frame(partial));
    if (!r.ok) throw new Error('expected ok');
    expect(r.telemetry.radios.xpdr.code).toBeNull();
    expect(r.telemetry.radios.com1.activeKhz).toBeNull();
    expect(r.telemetry.position.vsFpm).toBeNull();
  });

  it('rejects frames missing required values', () => {
    const { lat: _lat, ...noLat } = base;
    const r = new TelemetryNormalizer('mock').normalize(frame(noLat));
    expect(r).toEqual({ ok: false, missing: ['lat'] });
  });

  it('holds the last valid track when nearly stationary', () => {
    const n = new TelemetryNormalizer('mock');
    n.normalize(frame(base));
    const r = n.normalize(frame({ ...base, gsMps: 0.2, trackTrue: 42 }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.telemetry.motion.trackTrueDeg).toBe(175);
  });

  it('flags staleness by frame age, but not while paused', () => {
    const n = new TelemetryNormalizer('mock', { staleAfterMs: 1500 });
    const stale = n.normalize(frame(base, 1000), 3000);
    const paused = n.normalize(frame({ ...base, paused: 1 }, 1000), 3000);
    if (!stale.ok || !paused.ok) throw new Error('expected ok');
    expect(stale.telemetry.quality.stale).toBe(true);
    expect(paused.telemetry.quality.stale).toBe(false);
    expect(paused.telemetry.quality.paused).toBe(true);
  });
});

describe('decodeDataString', () => {
  it('decodes base64 and byte arrays, trimming NULs', () => {
    expect(decodeDataString(Buffer.from('PA28-161\0\0\0').toString('base64'))).toBe('PA28-161');
    expect(decodeDataString([78, 51, 49, 0, 0])).toBe('N31');
    expect(decodeDataString(Buffer.from('\0\0').toString('base64'))).toBeNull();
    expect(decodeDataString(42)).toBeNull();
  });
});
