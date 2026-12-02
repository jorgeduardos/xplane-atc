import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockSimAdapter, MockScenarioSchema } from '../../src/core/sim/mock/MockSimAdapter';
import { ReplayAdapter } from '../../src/core/sim/replay/ReplayAdapter';
import { TelemetryRecorder, readRecording } from '../../src/core/telemetry/recording';
import { TelemetryNormalizer } from '../../src/core/telemetry/normalizer';
import type { NormalizedTelemetry } from '../../src/shared/telemetry';

const scenario = MockScenarioSchema.parse(
  JSON.parse(
    readFileSync(join(__dirname, '../../fixtures/scenarios/mock-kdwh-17r-departure.json'), 'utf8'),
  ),
);

describe('mock sim → recorder → replay', () => {
  it('replays a recording into identical normalized telemetry', async () => {
    let clock = 0;
    const mock = new MockSimAdapter(
      { ...scenario, loop: false },
      { autoRun: false, now: () => clock },
    );
    const path = join(mkdtempSync(join(tmpdir(), 'xpatc-')), 'rec.ndjson.gz');
    const recorder = new TelemetryRecorder(path, {
      source: 'mock',
      simVersion: 'mock',
      appVersion: 'test',
      startedEpochMs: 0,
    });
    const liveNorm = new TelemetryNormalizer('mock');
    const live: NormalizedTelemetry[] = [];
    mock.onFrame((f) => {
      recorder.addFrame(f);
      const r = liveNorm.normalize(f);
      if (r.ok) live.push(r.telemetry);
    });
    mock.onCommand((c) => recorder.addCommand(c));
    mock.start();
    for (let i = 0; i < 10_000 && !mock.isFinished; i++) {
      clock += 100;
      mock.tick(0.1);
    }
    await recorder.close();

    const parsed = readRecording(path);
    expect(parsed.rejected).toBe(0);
    expect(parsed.entries.filter((e) => e.kind === 'cmd')).toHaveLength(2); // PTT down + up

    const replayNorm = new TelemetryNormalizer('mock');
    const replayed: NormalizedTelemetry[] = [];
    const replay = new ReplayAdapter(parsed);
    replay.onFrame((f) => {
      const r = replayNorm.normalize(f);
      if (r.ok) replayed.push(r.telemetry);
    });
    replay.runAll(100); // first mock frame was at clock=100

    expect(replayed).toHaveLength(live.length);
    // Timing is rounded to 0.1 ms in the file; everything else must match exactly.
    const strip = (t: NormalizedTelemetry) => ({
      ...t,
      t: { ...t.t, monoMs: Math.round(t.t.monoMs) },
    });
    expect(replayed.map(strip)).toEqual(live.map(strip));
  });

  it('mock scenario climbs, turns, deviates and pauses as scripted', () => {
    let clock = 0;
    const mock = new MockSimAdapter(
      { ...scenario, loop: false },
      { autoRun: false, now: () => clock },
    );
    const norm = new TelemetryNormalizer('mock');
    const seen: NormalizedTelemetry[] = [];
    mock.onFrame((f) => {
      const r = norm.normalize(f);
      if (r.ok) seen.push(r.telemetry);
    });
    mock.start();
    for (let i = 0; i < 10_000 && !mock.isFinished; i++) {
      clock += 100;
      mock.tick(0.1);
    }
    const maxAlt = Math.max(...seen.map((t) => t.position.altMslTrueFt));
    expect(maxAlt).toBeGreaterThan(3300);
    expect(maxAlt).toBeLessThan(3400);
    expect(seen.some((t) => !t.state.onGround)).toBe(true);
    expect(seen.some((t) => t.radios.com1.activeKhz === 119700)).toBe(true);
    expect(seen.filter((t) => t.quality.paused)).toHaveLength(1); // X-Plane-like: one frame then silence
    const last = seen[seen.length - 1];
    expect(Math.round(last?.motion.headingTrueDeg ?? 0)).toBe(110);
  });
});
