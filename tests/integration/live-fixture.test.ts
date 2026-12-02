import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRecording } from '../../src/core/telemetry/recording';
import { ReplayAdapter } from '../../src/core/sim/replay/ReplayAdapter';
import { TelemetryNormalizer } from '../../src/core/telemetry/normalizer';
import { NormalizedTelemetrySchema, type NormalizedTelemetry } from '../../src/shared/telemetry';

// Real telemetry recorded from X-Plane 12.4.4 (AeroSphere PA28-161, autopilot
// cruise near 3,870 ft west of KDWH) on 2026-12-02 via XPlaneWebAdapter.
const fixture = join(__dirname, '../../fixtures/telemetry/xp1244-pa28-cruise-60s.ndjson.gz');

function load(): NormalizedTelemetry[] {
  const parsed = readRecording(fixture);
  expect(parsed.rejected).toBe(0);
  expect(parsed.header.simVersion).toBe('12.4.4');
  const norm = new TelemetryNormalizer('replay');
  const out: NormalizedTelemetry[] = [];
  const replay = new ReplayAdapter(parsed);
  replay.onFrame((f) => {
    const r = norm.normalize(f);
    if (r.ok) out.push(r.telemetry);
  });
  replay.runAll();
  return out;
}

const rad = Math.PI / 180;

describe('live X-Plane fixture', () => {
  const frames = load();

  it('normalizes every frame into a schema-valid snapshot', () => {
    expect(frames.length).toBeGreaterThan(400);
    for (const t of frames) expect(NormalizedTelemetrySchema.safeParse(t).success).toBe(true);
  });

  it('decodes aircraft strings and trims engines to the aircraft engine count', () => {
    const t = frames.at(-1)!;
    expect(t.aircraft.icaoType).toBe('PA28-161');
    expect(t.state.enginesRunning).toEqual([true]);
  });

  it('reports east magnetic variation near Houston (sim sign convention handled)', () => {
    const v = frames.at(-1)!.motion.magVarDeg!;
    expect(v).toBeGreaterThan(1);
    expect(v).toBeLessThan(3);
  });

  it('reports wind at the aircraft consistent with the wind triangle', () => {
    for (const t of frames.filter((_, i) => i % 25 === 0)) {
      const { tasKt, headingTrueDeg, gsKt, trackTrueDeg } = t.motion;
      // ground vector − air vector = wind (blowing toward)
      const ax = tasKt! * Math.sin(headingTrueDeg * rad);
      const ay = tasKt! * Math.cos(headingTrueDeg * rad);
      const gx = gsKt * Math.sin(trackTrueDeg! * rad);
      const gy = gsKt * Math.cos(trackTrueDeg! * rad);
      const wx = gx - ax;
      const wy = gy - ay;
      const speed = Math.hypot(wx, wy);
      const fromDeg = (Math.atan2(-wx, -wy) / rad + 360) % 360;
      expect(Math.abs(speed - t.environment.windKt!)).toBeLessThan(5);
      const dirErr = Math.abs(((fromDeg - t.environment.windDirTrueDeg! + 540) % 360) - 180);
      expect(dirErr).toBeLessThan(12);
    }
  });

  it('has the sim heartbeat advancing every frame (staleness detection relies on it)', () => {
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i]!.t.simZuluSec!).toBeGreaterThan(frames[i - 1]!.t.simZuluSec!);
    }
  });
});
