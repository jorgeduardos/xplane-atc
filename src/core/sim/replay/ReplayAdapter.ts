import { Emitter } from '../../util/emitter';
import type { ParsedRecording } from '../../telemetry/recording';
import type {
  AdapterDiagnostics,
  CommandEvent,
  RawFrame,
  SimAdapter,
  SimConnectionState,
  Unsubscribe,
} from '../SimAdapter';

export interface ReplayOptions {
  speed?: number;
  loop?: boolean;
  now?: () => number;
}

/**
 * Replays a parsed recording with original timing (scaled by `speed`).
 * Frame monoMs values are re-based on the replay clock, so downstream
 * staleness logic behaves exactly as it did live, including gaps.
 */
export class ReplayAdapter implements SimAdapter {
  readonly id = 'replay' as const;
  private readonly stateEmitter = new Emitter<SimConnectionState>();
  private readonly frameEmitter = new Emitter<RawFrame>();
  private readonly commandEmitter = new Emitter<CommandEvent>();
  private state: SimConnectionState = { kind: 'disconnected' };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private index = 0;
  private startMono = 0;
  private frames = 0;
  private lastFrameMonoMs: number | null = null;
  private readonly speed: number;
  private readonly loop: boolean;
  private readonly now: () => number;

  constructor(
    private readonly recording: ParsedRecording,
    opts: ReplayOptions = {},
  ) {
    this.speed = opts.speed ?? 1;
    this.loop = opts.loop ?? false;
    this.now = opts.now ?? (() => performance.now());
  }

  start(): void {
    this.index = 0;
    this.startMono = this.now();
    this.setState({
      kind: 'streaming',
      simVersion: this.recording.header.simVersion,
      apiVersion: 'replay',
    });
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.setState({ kind: 'disconnected', reason: 'stopped' });
  }

  /** Emit every entry synchronously with synthetic timestamps (tests, benchmarks). */
  runAll(baseMonoMs = 0): void {
    for (const entry of this.recording.entries) this.emitEntry(entry, baseMonoMs + entry.dt);
  }

  onState(cb: (s: SimConnectionState) => void): Unsubscribe {
    cb(this.state);
    return this.stateEmitter.on(cb);
  }
  onFrame(cb: (f: RawFrame) => void): Unsubscribe {
    return this.frameEmitter.on(cb);
  }
  onCommand(cb: (c: CommandEvent) => void): Unsubscribe {
    return this.commandEmitter.on(cb);
  }

  diagnostics(): AdapterDiagnostics {
    return {
      source: this.id,
      state: this.state,
      resolved: [],
      missing: [],
      framesReceived: this.frames,
      lastFrameMonoMs: this.lastFrameMonoMs,
      reconnects: 0,
      lastError:
        this.recording.rejected > 0 ? `${this.recording.rejected} malformed lines skipped` : null,
    };
  }

  private scheduleNext(): void {
    const entry = this.recording.entries[this.index];
    if (!entry) {
      if (this.loop && this.recording.entries.length > 0) {
        this.start();
      } else {
        this.setState({ kind: 'disconnected', reason: 'replay finished' });
      }
      return;
    }
    const due = this.startMono + entry.dt / this.speed;
    const delay = Math.max(0, due - this.now());
    this.timer = setTimeout(() => {
      this.emitEntry(entry, this.now());
      this.index += 1;
      this.scheduleNext();
    }, delay);
  }

  private emitEntry(entry: ParsedRecording['entries'][number], monoMs: number): void {
    if (entry.kind === 'cmd') {
      this.commandEmitter.emit({ name: entry.name, active: entry.active, monoMs });
      return;
    }
    this.frames += 1;
    this.lastFrameMonoMs = monoMs;
    this.frameEmitter.emit({ monoMs, epochMs: entry.frame.epochMs, values: entry.frame.values });
  }

  private setState(s: SimConnectionState): void {
    this.state = s;
    this.stateEmitter.emit(s);
  }
}
