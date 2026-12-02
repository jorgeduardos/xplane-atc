import type { NormalizedTelemetry } from '../../shared/telemetry';
import type { SimStatus } from '../../shared/ipc';
import { Emitter } from '../util/emitter';
import type { CommandEvent, RawFrame, SimAdapter, Unsubscribe } from '../sim/SimAdapter';
import { TelemetryNormalizer } from './normalizer';
import { TelemetryRecorder } from './recording';

export interface TelemetryServiceOptions {
  staleAfterMs?: number;
  now?: () => number;
  /** Watchdog period for staleness re-evaluation. */
  watchdogMs?: number;
  appVersion?: string;
}

/**
 * Owns the active SimAdapter and turns its raw frames into normalized
 * telemetry. A watchdog re-emits the last snapshot flagged `stale` when
 * frames stop arriving while the sim is not paused (X-Plane only pushes
 * changed values; zulu_time_sec guarantees a change every frame when running).
 */
export class TelemetryService {
  readonly telemetry = new Emitter<NormalizedTelemetry>();
  readonly status = new Emitter<SimStatus>();
  readonly rawFrames = new Emitter<RawFrame>();
  readonly commands = new Emitter<CommandEvent>();

  private adapter: SimAdapter | null = null;
  private normalizer: TelemetryNormalizer | null = null;
  private subs: Unsubscribe[] = [];
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private recorder: TelemetryRecorder | null = null;
  private lastFrame: RawFrame | null = null;
  private lastTelemetry: NormalizedTelemetry | null = null;
  private invalidReason: string | null = null;
  private pttActive = false;
  private lastPttCommand: string | null = null;
  private frameTimes: number[] = [];
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private readonly watchdogMs: number;
  private readonly appVersion: string;

  constructor(opts: TelemetryServiceOptions = {}) {
    this.staleAfterMs = opts.staleAfterMs ?? 1500;
    this.now = opts.now ?? (() => performance.now());
    this.watchdogMs = opts.watchdogMs ?? 250;
    this.appVersion = opts.appVersion ?? '0.0.0';
  }

  get latest(): NormalizedTelemetry | null {
    return this.lastTelemetry;
  }

  async setAdapter(adapter: SimAdapter, staleAfterMs = this.staleAfterMs): Promise<void> {
    await this.detach();
    this.adapter = adapter;
    this.normalizer = new TelemetryNormalizer(adapter.id, { staleAfterMs });
    this.lastFrame = null;
    this.lastTelemetry = null;
    this.invalidReason = null;
    this.frameTimes = [];
    this.subs = [
      adapter.onState(() => this.publishStatus()),
      adapter.onFrame((f) => this.handleFrame(f)),
      adapter.onCommand((c) => this.handleCommand(c)),
    ];
    this.watchdog = setInterval(() => this.checkStale(), this.watchdogMs);
    adapter.start();
    this.publishStatus();
  }

  async detach(): Promise<void> {
    for (const u of this.subs) u();
    this.subs = [];
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.adapter) await this.adapter.stop();
    this.adapter = null;
  }

  async shutdown(): Promise<void> {
    await this.stopRecording();
    await this.detach();
  }

  startRecording(path: string): void {
    if (this.recorder) throw new Error('already recording');
    const diag = this.adapter?.diagnostics();
    const simVersion = diag && diag.state.kind === 'streaming' ? diag.state.simVersion : null;
    this.recorder = new TelemetryRecorder(path, {
      source: this.adapter?.id ?? 'mock',
      simVersion,
      appVersion: this.appVersion,
      startedEpochMs: Date.now(),
    });
    this.publishStatus();
  }

  async stopRecording(): Promise<string | null> {
    const rec = this.recorder;
    this.recorder = null;
    if (!rec) return null;
    await rec.close();
    this.publishStatus();
    return rec.path;
  }

  /** Re-evaluate staleness (exposed for deterministic tests). */
  checkStale(): void {
    if (!this.lastFrame || !this.normalizer || !this.lastTelemetry) return;
    const now = this.now();
    const wasStale = this.lastTelemetry.quality.stale;
    const age = now - this.lastFrame.monoMs;
    const stale = !this.lastTelemetry.quality.paused && age > this.normalizer.staleThresholdMs;
    if (stale && !wasStale) {
      const r = this.normalizer.normalize(this.lastFrame, now);
      if (r.ok) {
        this.lastTelemetry = r.telemetry;
        this.telemetry.emit(r.telemetry);
        this.publishStatus();
      }
    }
  }

  private handleFrame(frame: RawFrame): void {
    if (!this.normalizer) return;
    this.lastFrame = frame;
    this.recorder?.addFrame(frame);
    this.rawFrames.emit(frame);
    this.frameTimes.push(frame.monoMs);
    if (this.frameTimes.length > 20) this.frameTimes.shift();

    const r = this.normalizer.normalize(frame, frame.monoMs);
    const prevInvalid = this.invalidReason;
    if (!r.ok) {
      this.invalidReason = `missing required: ${r.missing.join(', ')}`;
      if (prevInvalid !== this.invalidReason) this.publishStatus();
      return;
    }
    this.invalidReason = null;
    this.lastTelemetry = r.telemetry;
    this.telemetry.emit(r.telemetry);
    if (prevInvalid !== null || this.frameTimes.length % 10 === 0) this.publishStatus();
  }

  private handleCommand(c: CommandEvent): void {
    this.recorder?.addCommand(c);
    this.commands.emit(c);
    this.pttActive = c.active;
    this.lastPttCommand = c.name;
    this.publishStatus();
  }

  private frameRate(): number {
    const t = this.frameTimes;
    if (t.length < 2) return 0;
    const first = t[0] as number;
    const last = t[t.length - 1] as number;
    const span = last - first;
    return span > 0 ? ((t.length - 1) * 1000) / span : 0;
  }

  private publishStatus(): void {
    const diag = this.adapter?.diagnostics();
    if (!diag || !this.adapter) return;
    this.status.emit({
      source: this.adapter.id,
      state: diag.state,
      framesReceived: diag.framesReceived,
      frameRateHz: Math.round(this.frameRate() * 10) / 10,
      resolvedCount: diag.resolved.length,
      missing: [...diag.missing],
      typeMismatches: diag.resolved
        .filter((r) => !r.typeMatches)
        .map((r) => `${r.name} (${r.valueType})`),
      reconnects: diag.reconnects,
      lastError: diag.lastError,
      invalidReason: this.invalidReason,
      recording: {
        active: this.recorder !== null,
        path: this.recorder?.path ?? null,
        lines: this.recorder?.lineCount ?? 0,
      },
      ptt: { active: this.pttActive, lastCommand: this.lastPttCommand },
    });
  }
}
