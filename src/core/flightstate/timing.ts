import type { NormalizedTelemetry } from '../../shared/telemetry';

/**
 * Sim-scaled clock: advances with wall time between frames × sim speed,
 * frozen while paused or stale, gaps clamped (so a dropout doesn't satisfy dwells).
 */
export class SimClock {
  private lastMono: number | null = null;
  ms = 0;

  constructor(private readonly maxGapMs: number) {}

  advance(t: NormalizedTelemetry): number {
    const mono = t.t.monoMs;
    if (this.lastMono !== null && !t.quality.paused && !t.quality.stale) {
      const dt = Math.min(Math.max(mono - this.lastMono, 0), this.maxGapMs);
      this.ms +=
        dt * Math.max(t.quality.simSpeed, 0) * Math.max(t.quality.groundSpeedMultiplier, 1);
    }
    this.lastMono = mono;
    return this.ms;
  }
}

/** True once `cond` has held continuously for `ms` of sim time. */
export class Dwell {
  private since: number | null = null;
  constructor(private readonly ms: number) {}
  update(cond: boolean, nowMs: number): boolean {
    if (!cond) {
      this.since = null;
      return false;
    }
    this.since ??= nowMs;
    return nowMs - this.since >= this.ms;
  }
  reset(): void {
    this.since = null;
  }
}

/** Reports a value change only after the new value has been stable for `ms`. */
export class Debounced<T> {
  private stable: T | undefined;
  private candidate: T | undefined;
  private since = 0;
  constructor(
    private readonly ms: number,
    private readonly eq: (a: T, b: T) => boolean = (a, b) => a === b,
  ) {}
  /** Returns { from, to } when a debounced change is confirmed. */
  update(v: T, nowMs: number): { from: T; to: T } | null {
    if (this.stable === undefined) {
      this.stable = v;
      return null;
    }
    if (this.eq(v, this.stable)) {
      this.candidate = undefined;
      return null;
    }
    if (this.candidate === undefined || !this.eq(v, this.candidate)) {
      this.candidate = v;
      this.since = nowMs;
    }
    if (nowMs - this.since >= this.ms) {
      const from = this.stable;
      this.stable = v;
      this.candidate = undefined;
      return { from, to: v };
    }
    return null;
  }
}
