import type { RawKey } from './datarefs';

export type SimSourceId = 'xplane-web' | 'mock' | 'replay';

export type SimConnectionState =
  | { kind: 'disconnected'; reason?: string; retryInMs?: number }
  | { kind: 'connecting' }
  | { kind: 'connected-no-flight'; simVersion: string | null }
  | { kind: 'resolving' }
  | { kind: 'streaming'; simVersion: string | null; apiVersion: string };

export type RawValue = number | number[] | string;

/** A full (merged) view of the latest raw values. */
export interface RawFrame {
  /** Monotonic receive time in ms (performance.now() based). */
  readonly monoMs: number;
  /** Wall clock receive time, epoch ms. */
  readonly epochMs: number;
  readonly values: Readonly<Partial<Record<RawKey, RawValue>>>;
}

export interface CommandEvent {
  readonly name: string;
  readonly active: boolean;
  readonly monoMs: number;
}

export interface ResolvedRef {
  readonly key: RawKey;
  readonly name: string;
  readonly id: number;
  readonly valueType: string;
  readonly typeMatches: boolean;
}

export interface AdapterDiagnostics {
  readonly source: SimSourceId;
  readonly state: SimConnectionState;
  readonly resolved: readonly ResolvedRef[];
  readonly missing: readonly string[];
  readonly framesReceived: number;
  readonly lastFrameMonoMs: number | null;
  readonly reconnects: number;
  readonly lastError: string | null;
}

export type Unsubscribe = () => void;

export interface SimAdapter {
  readonly id: SimSourceId;
  start(): void;
  stop(): Promise<void>;
  onState(cb: (s: SimConnectionState) => void): Unsubscribe;
  onFrame(cb: (f: RawFrame) => void): Unsubscribe;
  onCommand(cb: (c: CommandEvent) => void): Unsubscribe;
  diagnostics(): AdapterDiagnostics;
}
