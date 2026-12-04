import { Emitter } from '../util/emitter';
import type { PricingTable } from './pricing';
import {
  MIN_PTT_MS,
  type AiConnState,
  type AiProvider,
  type AtcAudioChunk,
  type BillingGate,
  type EndResult,
  type RealtimeSocket,
  type SocketFactory,
  type TranscriptEntry,
  type TurnContext,
} from './provider';
import {
  isKnownEvent,
  ServerEventSchemas,
  type ServerEvent,
  type ServerEventType,
} from './realtimeEvents';
import type { ToolRouter } from './tools/router';
import { priceResponse, priceTranscription, type UsageRecord } from './usage';

export interface OpenAIRealtimeOptions {
  socket: SocketFactory;
  /** Read once at connect time; never stored on the provider. */
  apiKey: () => Promise<string>;
  model: string;
  voice: string;
  transcriptionModel: string | null;
  instructions: string;
  router: ToolRouter;
  pricing: () => PricingTable;
  gate: BillingGate;
  nowMs: () => number;
  newId: () => string;
  /** Tool→response rounds allowed per turn (runaway-cost guard). */
  maxToolRounds?: number;
  url?: string;
}

/** input_audio_buffer.commit needs at least 100 ms of audio (24 kHz PCM16). */
const MIN_COMMIT_SAMPLES = 2400;
const SAMPLE_RATE = 24000;

/**
 * OpenAI Realtime over WebSocket from main (OPENAI_INTEGRATION §1, §4, §13).
 * Push-to-talk only: turn detection is off, nothing is sent outside a
 * transmission, and every billable send asks the BillingGate first.
 */
export class OpenAIRealtimeProvider implements AiProvider {
  readonly id = 'openai-realtime' as const;
  readonly state = new Emitter<AiConnState>();
  readonly transcript = new Emitter<TranscriptEntry>();
  readonly audio = new Emitter<AtcAudioChunk>();
  readonly usage = new Emitter<UsageRecord>();
  readonly errors = new Emitter<string>();
  readonly responseDone = new Emitter<{ itemId: string | null }>();

  private sock: RealtimeSocket | null = null;
  private st: AiConnState = { kind: 'idle' };
  private readonly sessionId: string;
  private responseActive = false;
  private responseQueued = false;
  private toolOutputPending = false;
  private toolRounds = 0;
  private transmitting = false;
  private pttStartMs = 0;
  /** PCM16 samples appended in the current transmission (24 kHz). */
  private appendedSamples = 0;
  private pttBlocked = false;
  private lastPttSeconds = 0;
  private turnFacility: string | null = null;
  private currentAtcItem: string | null = null;
  private readonly atcText = new Map<string, string>();
  private readonly pilotSeconds = new Map<string, number>();
  private readonly pilotFacility = new Map<string, string | null>();
  private closing = false;

  constructor(private readonly o: OpenAIRealtimeOptions) {
    this.sessionId = o.newId();
  }

  current(): AiConnState {
    return this.st;
  }

  async connect(): Promise<void> {
    if (this.sock) return;
    this.closing = false;
    this.set({ kind: 'connecting' });
    const url =
      this.o.url ?? `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(this.o.model)}`;
    let sock: RealtimeSocket;
    try {
      const key = await this.o.apiKey();
      sock = this.o.socket(url, { Authorization: `Bearer ${key}` });
    } catch (e) {
      this.set({
        kind: 'error',
        message: e instanceof Error ? e.message.slice(0, 200) : 'connect failed',
      });
      return;
    }
    this.sock = sock;
    return new Promise((resolve) => {
      sock.onMessage((data) => {
        this.onMessage(data);
        if (this.st.kind === 'ready' || this.st.kind === 'error') resolve();
      });
      sock.onError((err) => {
        // ws error messages can include the URL, never the key; still keep them short.
        this.errors.emit(`socket: ${err.message.slice(0, 200)}`);
      });
      sock.onClose((code, reason) => {
        this.sock = null;
        this.responseActive = false;
        this.transmitting = false;
        if (this.st.kind !== 'error')
          this.set({
            kind: 'closed',
            reason: this.closing
              ? 'closed'
              : `connection closed (${code}${reason ? `: ${reason.slice(0, 100)}` : ''})`,
          });
        resolve();
      });
    });
  }

  close(reason = 'closed'): void {
    this.closing = true;
    this.sock?.close(1000, reason);
    this.sock = null;
    this.set({ kind: 'closed', reason });
  }

  // ---- pilot transmissions --------------------------------------------------

  beginPilotTransmission(played: { itemId: string; ms: number } | null): boolean {
    if (!this.ready()) return false;
    this.transmitting = true;
    this.pttStartMs = this.o.nowMs();
    this.appendedSamples = 0;
    // The append itself is billed when a response consumes it; refuse audio up front when blocked.
    this.pttBlocked = !this.o.gate.allows();
    // The pilot is talking over ATC: drop any follow-up the cancelled response would have triggered.
    this.toolOutputPending = false;
    this.responseQueued = false;
    if (this.responseActive) this.send({ type: 'response.cancel' });
    if (played)
      this.send({
        type: 'conversation.item.truncate',
        item_id: played.itemId,
        content_index: 0,
        audio_end_ms: Math.max(0, Math.round(played.ms)),
      });
    this.send({ type: 'input_audio_buffer.clear' });
    return !this.pttBlocked;
  }

  appendPilotAudio(pcm16: Int16Array): void {
    if (!this.transmitting || this.pttBlocked || !this.ready() || pcm16.length === 0) return;
    this.appendedSamples += pcm16.length;
    this.send({ type: 'input_audio_buffer.append', audio: toBase64(pcm16) });
  }

  endPilotTransmission(ctx: TurnContext): EndResult {
    if (!this.transmitting) return 'not_transmitting';
    this.transmitting = false;
    if (!this.ready()) return 'not_connected';
    const heldMs = this.o.nowMs() - this.pttStartMs;
    if (this.pttBlocked) return 'blocked';
    if (heldMs < MIN_PTT_MS) {
      this.send({ type: 'input_audio_buffer.clear' });
      return 'too_short';
    }
    // The API rejects a commit under 100 ms of audio; the mic never delivered it.
    if (this.appendedSamples < MIN_COMMIT_SAMPLES) {
      this.send({ type: 'input_audio_buffer.clear' });
      return 'no_audio';
    }
    this.lastPttSeconds = heldMs / 1000;
    this.turnFacility = ctx.facility;
    this.addContext(ctx.items);
    this.send({ type: 'input_audio_buffer.commit' });
    if (!ctx.respond) return 'note_only';
    return this.startTurn() ? 'sent' : 'blocked';
  }

  sendPilotText(text: string, ctx: TurnContext): EndResult {
    if (!this.ready()) return 'not_connected';
    const clean = text.trim().slice(0, 500);
    if (!clean) return 'too_short';
    this.turnFacility = ctx.facility;
    this.addContext(ctx.items);
    this.send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: clean }] },
    });
    this.transcript.emit({
      id: this.o.newId(),
      role: 'pilot',
      text: clean,
      final: true,
      atMs: this.o.nowMs(),
      facility: ctx.facility,
    });
    if (!ctx.respond) return 'note_only';
    return this.startTurn() ? 'sent' : 'blocked';
  }

  requestControllerTransmission(taskText: string, ctx: TurnContext): EndResult {
    if (!this.ready()) return 'not_connected';
    if (!this.o.gate.allows()) return 'blocked';
    this.turnFacility = ctx.facility;
    this.addContext([...ctx.items, taskText]);
    return this.startTurn() ? 'sent' : 'blocked';
  }

  // ---- internals ------------------------------------------------------------

  private ready(): boolean {
    return this.st.kind === 'ready' && this.sock !== null;
  }

  private set(s: AiConnState): void {
    this.st = s;
    this.state.emit(s);
  }

  private send(ev: Record<string, unknown>): void {
    this.sock?.send(JSON.stringify(ev));
  }

  private addContext(items: string[]): void {
    for (const text of items)
      this.send({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] },
      });
  }

  private startTurn(): boolean {
    this.toolRounds = 0;
    return this.requestResponse();
  }

  /** The one place `response.create` is sent. */
  private requestResponse(): boolean {
    if (!this.o.gate.allows()) {
      this.errors.emit('AI budget reached: response not requested.');
      return false;
    }
    if (this.responseActive) {
      this.responseQueued = true;
      return true;
    }
    this.responseActive = true;
    this.send({ type: 'response.create' });
    return true;
  }

  private sessionConfig(): Record<string, unknown> {
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        instructions: this.o.instructions,
        tools: this.o.router.definitions(),
        tool_choice: 'auto',
        truncation: { type: 'retention_ratio', retention_ratio: 0.8 },
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
            turn_detection: null,
            ...(this.o.transcriptionModel
              ? { transcription: { model: this.o.transcriptionModel } }
              : {}),
          },
          output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice: this.o.voice },
        },
      },
    };
  }

  private onMessage(data: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      this.errors.emit('server sent invalid JSON');
      return;
    }
    const type =
      typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
    if (typeof type !== 'string' || !isKnownEvent(type)) return;
    const parsed = ServerEventSchemas[type].safeParse(raw);
    if (!parsed.success) {
      this.errors.emit(`malformed ${type}`);
      return;
    }
    this.handle(type, parsed.data);
  }

  private handle<K extends ServerEventType>(type: K, e: ServerEvent<K>): void {
    const now = this.o.nowMs();
    switch (type) {
      case 'session.created':
        this.send(this.sessionConfig());
        return;
      case 'session.updated':
        if (this.st.kind === 'connecting')
          this.set({
            kind: 'ready',
            sessionId: this.sessionId,
            model: this.o.model,
            openedAtMs: now,
          });
        return;
      case 'error': {
        const err = (e as ServerEvent<'error'>).error;
        const msg = `${err.code ?? err.type ?? 'error'}: ${(err.message ?? '').slice(0, 300)}`;
        this.errors.emit(msg);
        // Errors before the session is ready (bad key, unknown model) are fatal.
        if (this.st.kind === 'connecting') {
          this.set({ kind: 'error', message: msg });
          this.closing = true;
          this.sock?.close(1000, 'setup failed');
        }
        return;
      }
      case 'response.created':
        this.responseActive = true;
        return;
      case 'response.output_item.added': {
        const item = (e as ServerEvent<'response.output_item.added'>).item;
        if (item.type === 'message' && item.role === 'assistant' && item.id)
          this.currentAtcItem = item.id;
        return;
      }
      case 'response.output_audio.delta': {
        const d = e as ServerEvent<'response.output_audio.delta'>;
        this.currentAtcItem = d.item_id;
        const pcm = fromBase64(d.delta);
        if (pcm.length) this.audio.emit({ itemId: d.item_id, pcm16: pcm });
        return;
      }
      case 'response.output_audio_transcript.delta': {
        const d = e as ServerEvent<'response.output_audio_transcript.delta'>;
        const text = (this.atcText.get(d.item_id) ?? '') + d.delta;
        this.atcText.set(d.item_id, text);
        this.transcript.emit({
          id: d.item_id,
          role: 'atc',
          text,
          final: false,
          atMs: now,
          facility: this.turnFacility,
        });
        return;
      }
      case 'response.output_audio_transcript.done':
      case 'response.output_text.done': {
        const d = e as { item_id: string; transcript?: string; text?: string };
        this.atcText.delete(d.item_id);
        this.transcript.emit({
          id: d.item_id,
          role: 'atc',
          text: d.transcript ?? d.text ?? '',
          final: true,
          atMs: now,
          facility: this.turnFacility,
        });
        return;
      }
      case 'response.function_call_arguments.done': {
        const d = e as ServerEvent<'response.function_call_arguments.done'>;
        const output = this.o.router.execute(d.name, d.arguments);
        this.send({
          type: 'conversation.item.create',
          item: { type: 'function_call_output', call_id: d.call_id, output },
        });
        // A tool with nothing to say (correct readback) ends the turn: no follow-up response.
        if (!endsTurn(output)) this.toolOutputPending = true;
        return;
      }
      case 'response.done': {
        const r = (e as ServerEvent<'response.done'>).response;
        this.responseActive = false;
        if (r.usage)
          this.usage.emit(
            priceResponse(r.usage, this.o.model, this.o.pricing(), this.sessionId, now),
          );
        this.responseDone.emit({ itemId: this.currentAtcItem });
        if (this.toolOutputPending) {
          this.toolOutputPending = false;
          this.toolRounds += 1;
          if (this.toolRounds > (this.o.maxToolRounds ?? 3)) {
            this.errors.emit(
              'tool-call limit for this turn reached; not requesting another response',
            );
            return;
          }
          this.requestResponse();
        } else if (this.responseQueued) {
          this.responseQueued = false;
          this.requestResponse();
        }
        return;
      }
      case 'input_audio_buffer.committed': {
        const d = e as ServerEvent<'input_audio_buffer.committed'>;
        this.pilotSeconds.set(d.item_id, this.lastPttSeconds);
        this.pilotFacility.set(d.item_id, this.turnFacility);
        this.transcript.emit({
          id: d.item_id,
          role: 'pilot',
          text: '…',
          final: false,
          atMs: now,
          facility: this.turnFacility,
        });
        return;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const d = e as ServerEvent<'conversation.item.input_audio_transcription.completed'>;
        this.transcript.emit({
          id: d.item_id,
          role: 'pilot',
          text: d.transcript.trim(),
          final: true,
          atMs: now,
          facility: this.pilotFacility.get(d.item_id) ?? null,
        });
        if (this.o.transcriptionModel)
          this.usage.emit(
            priceTranscription(
              d.usage as never,
              this.o.transcriptionModel,
              this.o.pricing(),
              this.sessionId,
              now,
              this.pilotSeconds.get(d.item_id) ?? 0,
            ),
          );
        this.pilotSeconds.delete(d.item_id);
        this.pilotFacility.delete(d.item_id);
        return;
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const d = e as ServerEvent<'conversation.item.input_audio_transcription.failed'>;
        this.transcript.emit({
          id: d.item_id,
          role: 'pilot',
          text: '(transcription unavailable)',
          final: true,
          atMs: now,
          facility: this.pilotFacility.get(d.item_id) ?? null,
        });
        return;
      }
    }
  }
}

function toBase64(pcm: Int16Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}

function fromBase64(b64: string): Int16Array {
  const buf = Buffer.from(b64, 'base64');
  const even = buf.byteLength - (buf.byteLength % 2);
  const out = new Int16Array(even / 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

/** The tool result asks for silence (`end_turn`); malformed output never does. */
function endsTurn(output: string): boolean {
  try {
    return (JSON.parse(output) as { end_turn?: unknown }).end_turn === true;
  } catch {
    return false;
  }
}
