import type { Emitter } from '../util/emitter';
import type { UsageRecord } from './usage';

export type AiConnState =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'ready'; sessionId: string; model: string; openedAtMs: number }
  | { kind: 'error'; message: string }
  | { kind: 'closed'; reason: string };

export interface TranscriptEntry {
  /** Stable per transmission; partial updates reuse it. */
  id: string;
  role: 'pilot' | 'atc' | 'system';
  text: string;
  final: boolean;
  atMs: number;
  /** Facility the pilot was talking to / ATC answered as. */
  facility: string | null;
}

export interface AtcAudioChunk {
  itemId: string;
  /** PCM16 mono 24 kHz, little-endian. */
  pcm16: Int16Array;
}

/** System-role text items placed before the pilot's audio ([RADAR], [FREQ]). */
export interface TurnContext {
  items: string[];
  facility: string | null;
  /** false: commit the audio as a note but don't ask for a reply (no facility on frequency). */
  respond: boolean;
}

/** Billing gate (BudgetGuard), checked before every billable send. */
export interface BillingGate {
  allows(): boolean;
}

export type EndResult =
  | 'sent'
  | 'too_short'
  /** PTT held, but (almost) no microphone audio arrived: nothing is sent. */
  | 'no_audio'
  | 'blocked'
  | 'not_transmitting'
  | 'not_connected'
  | 'note_only';

export interface AiProvider {
  readonly id: 'openai-realtime' | 'mock';
  readonly state: Emitter<AiConnState>;
  readonly transcript: Emitter<TranscriptEntry>;
  readonly audio: Emitter<AtcAudioChunk>;
  readonly usage: Emitter<UsageRecord>;
  /** Non-fatal provider errors for the dev log. */
  readonly errors: Emitter<string>;
  /** ATC output finished (all audio for the item has been delivered). */
  readonly responseDone: Emitter<{ itemId: string | null }>;

  connect(): Promise<void>;
  close(reason?: string): void;
  current(): AiConnState;

  /** PTT down. `played` = how much of the interrupted ATC item the pilot actually heard. */
  beginPilotTransmission(played: { itemId: string; ms: number } | null): boolean;
  appendPilotAudio(pcm16: Int16Array): void;
  endPilotTransmission(ctx: TurnContext): EndResult;
  /** Typed pilot message (dev panel, mock tests). */
  sendPilotText(text: string, ctx: TurnContext): EndResult;
  /** Engine-authored transmission ([CONTROLLER TASK]). */
  requestControllerTransmission(taskText: string, ctx: TurnContext): EndResult;
}

/** Minimal socket so core never touches the network directly (CLAUDE.md rule 5). */
export interface RealtimeSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: (code: number, reason: string) => void): void;
  onError(cb: (err: Error) => void): void;
}
export type SocketFactory = (url: string, headers: Record<string, string>) => RealtimeSocket;

/** Pilot transmissions shorter than this are discarded (key clicks). */
export const MIN_PTT_MS = 250;
