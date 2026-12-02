// Zod-free IPC contract: safe to import from the sandboxed preload
// (which can only require 'electron'). Schemas live in ./ipc.ts.
import type { NormalizedTelemetry } from './telemetry';

export type SimSource = 'xplane-web' | 'mock' | 'replay';

export interface SimSettings {
  source: SimSource;
  host: string;
  port: number;
  staleAfterMs: number;
  replayPath: string | null;
  replaySpeed: number;
  mockSpeed: number;
}

export type SimStateView =
  | { kind: 'disconnected'; reason?: string; retryInMs?: number }
  | { kind: 'connecting' }
  | { kind: 'connected-no-flight'; simVersion: string | null }
  | { kind: 'resolving' }
  | { kind: 'streaming'; simVersion: string | null; apiVersion: string };

export interface SimStatus {
  source: SimSource;
  state: SimStateView;
  framesReceived: number;
  frameRateHz: number;
  resolvedCount: number;
  missing: string[];
  typeMismatches: string[];
  reconnects: number;
  lastError: string | null;
  invalidReason: string | null;
  recording: { active: boolean; path: string | null; lines: number };
  ptt: { active: boolean; lastCommand: string | null };
}

/** Raw frame forwarded to the developer panel (throttled). */
export interface RawFrameView {
  monoMs: number;
  values: Record<string, number | number[] | string>;
}

export interface RendererApi {
  getSettings(): Promise<SimSettings>;
  updateSettings(patch: Partial<SimSettings>): Promise<SimSettings>;
  chooseReplayFile(): Promise<string | null>;
  startRecording(): Promise<{ path: string } | { error: string }>;
  stopRecording(): Promise<{ path: string | null }>;
  openRecordingsFolder(): Promise<void>;
  onTelemetry(cb: (t: NormalizedTelemetry) => void): () => void;
  onStatus(cb: (s: SimStatus) => void): () => void;
  onRawFrame(cb: (f: RawFrameView) => void): () => void;
}

export const IPC = {
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  chooseReplayFile: 'replay:choose',
  startRecording: 'recording:start',
  stopRecording: 'recording:stop',
  openRecordingsFolder: 'recording:open-folder',
  telemetry: 'push:telemetry',
  status: 'push:status',
  rawFrame: 'push:raw-frame',
} as const;
