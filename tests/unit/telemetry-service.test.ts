import { describe, expect, it } from 'vitest';
import { TelemetryService } from '../../src/core/telemetry/TelemetryService';
import { Emitter } from '../../src/core/util/emitter';
import type {
  AdapterDiagnostics,
  CommandEvent,
  RawFrame,
  SimAdapter,
  SimConnectionState,
} from '../../src/core/sim/SimAdapter';
import type { NormalizedTelemetry } from '../../src/shared/telemetry';

class StubAdapter implements SimAdapter {
  readonly id = 'mock' as const;
  frames = new Emitter<RawFrame>();
  start(): void {}
  async stop(): Promise<void> {}
  onState(cb: (s: SimConnectionState) => void) {
    cb({ kind: 'streaming', simVersion: null, apiVersion: 'x' });
    return () => {};
  }
  onFrame(cb: (f: RawFrame) => void) {
    return this.frames.on(cb);
  }
  onCommand(_cb: (c: CommandEvent) => void) {
    return () => {};
  }
  diagnostics(): AdapterDiagnostics {
    return {
      source: 'mock',
      state: { kind: 'streaming', simVersion: null, apiVersion: 'x' },
      resolved: [],
      missing: [],
      framesReceived: 0,
      lastFrameMonoMs: null,
      reconnects: 0,
      lastError: null,
    };
  }
}

const values = {
  lat: 30,
  lon: -95,
  elevationM: 100,
  aglM: 50,
  headingTrue: 90,
  gsMps: 40,
  onGroundAny: 0,
  paused: 0,
  simSpeed: 1,
  zuluSec: 1,
};

describe('TelemetryService staleness watchdog', () => {
  it('emits a stale snapshot when frames stop, and recovers on the next frame', async () => {
    let now = 0;
    const svc = new TelemetryService({ now: () => now, watchdogMs: 1_000_000 });
    const out: NormalizedTelemetry[] = [];
    svc.telemetry.on((t) => out.push(t));
    const a = new StubAdapter();
    await svc.setAdapter(a, 1500);

    a.frames.emit({ monoMs: 0, epochMs: 0, values });
    now = 1000;
    svc.checkStale();
    expect(out.at(-1)?.quality.stale).toBe(false);
    now = 2000;
    svc.checkStale();
    expect(out.at(-1)?.quality.stale).toBe(true);
    svc.checkStale(); // no duplicate stale emissions
    expect(out.filter((t) => t.quality.stale)).toHaveLength(1);

    a.frames.emit({ monoMs: 2100, epochMs: 0, values: { ...values, zuluSec: 2 } });
    expect(out.at(-1)?.quality.stale).toBe(false);
    await svc.shutdown();
  });

  it('does not flag staleness while paused', async () => {
    let now = 0;
    const svc = new TelemetryService({ now: () => now, watchdogMs: 1_000_000 });
    const out: NormalizedTelemetry[] = [];
    svc.telemetry.on((t) => out.push(t));
    const a = new StubAdapter();
    await svc.setAdapter(a, 1500);
    a.frames.emit({ monoMs: 0, epochMs: 0, values: { ...values, paused: 1 } });
    now = 60_000;
    svc.checkStale();
    expect(out.every((t) => !t.quality.stale)).toBe(true);
    await svc.shutdown();
  });
});
