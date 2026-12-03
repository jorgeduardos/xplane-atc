import { spokenAltitude, spokenCallsign, spokenHeading, spokenMiles } from '../atc/phraseology';
import { Emitter } from '../util/emitter';
import type {
  AiConnState,
  AiProvider,
  AtcAudioChunk,
  EndResult,
  TranscriptEntry,
  TurnContext,
} from './provider';
import { MIN_PTT_MS } from './provider';
import type { ToolRouter } from './tools/router';
import type { UsageRecord } from './usage';

/**
 * Offline provider (OPENAI_INTEGRATION §11): no network, no cost. Typed pilot
 * text drives a small rule table that calls the real ToolRouter, so tools and
 * phraseology are exercised end to end. Spoken audio can't be understood
 * offline: a voice transmission gets "say again". Output is transcript text
 * only; the renderer speaks it with OS text-to-speech.
 */
export class MockAiProvider implements AiProvider {
  readonly id = 'mock' as const;
  readonly state = new Emitter<AiConnState>();
  readonly transcript = new Emitter<TranscriptEntry>();
  readonly audio = new Emitter<AtcAudioChunk>();
  readonly usage = new Emitter<UsageRecord>();
  readonly errors = new Emitter<string>();
  readonly responseDone = new Emitter<{ itemId: string | null }>();
  private st: AiConnState = { kind: 'idle' };
  private transmitting = false;
  private pttStart = 0;

  constructor(
    private readonly router: ToolRouter,
    private readonly nowMs: () => number,
    private readonly newId: () => string,
  ) {}

  current(): AiConnState {
    return this.st;
  }

  connect(): Promise<void> {
    this.st = { kind: 'ready', sessionId: this.newId(), model: 'mock', openedAtMs: this.nowMs() };
    this.state.emit(this.st);
    return Promise.resolve();
  }

  close(reason = 'closed'): void {
    this.st = { kind: 'closed', reason };
    this.state.emit(this.st);
  }

  beginPilotTransmission(): boolean {
    if (this.st.kind !== 'ready') return false;
    this.transmitting = true;
    this.pttStart = this.nowMs();
    return true;
  }

  appendPilotAudio(): void {}

  endPilotTransmission(ctx: TurnContext): EndResult {
    if (!this.transmitting) return 'not_transmitting';
    this.transmitting = false;
    if (this.nowMs() - this.pttStart < MIN_PTT_MS) return 'too_short';
    this.emit(
      'pilot',
      '(voice transmission; the offline mock cannot transcribe audio)',
      ctx.facility,
    );
    if (!ctx.respond) return 'note_only';
    this.emit(
      'atc',
      `${this.callsign()}, say again. Type your transmission in the mock.`,
      ctx.facility,
    );
    return 'sent';
  }

  sendPilotText(text: string, ctx: TurnContext): EndResult {
    if (this.st.kind !== 'ready') return 'not_connected';
    const clean = text.trim().slice(0, 500);
    if (!clean) return 'too_short';
    this.emit('pilot', clean, ctx.facility);
    if (!ctx.respond) return 'note_only';
    this.emit('atc', this.answer(clean), ctx.facility);
    return 'sent';
  }

  requestControllerTransmission(taskText: string, ctx: TurnContext): EndResult {
    if (this.st.kind !== 'ready') return 'not_connected';
    const say = /say: "([^"]+)"/.exec(taskText)?.[1];
    if (!say) return 'blocked';
    this.emit('atc', say, ctx.facility);
    return 'sent';
  }

  private emit(role: 'pilot' | 'atc', text: string, facility: string | null): void {
    const id = this.newId();
    this.transcript.emit({ id, role, text, final: true, atMs: this.nowMs(), facility });
    if (role === 'atc') this.responseDone.emit({ itemId: id });
  }

  private tool(
    name: string,
    args: object = {},
  ): { ok: boolean; data?: any; error?: { code: string } } {
    return JSON.parse(this.router.execute(name, JSON.stringify(args)));
  }

  private callsign(): string {
    const s = this.tool('get_aircraft_state');
    const cs: string | null = s.ok
      ? s.data.callsign
      : (this.tool('get_flight_plan').data?.callsign ?? null);
    return cs ? spokenCallsign(cs) : 'Aircraft calling';
  }

  private answer(text: string): string {
    const cs = this.callsign();
    const t = text.toUpperCase();
    if (/\bALTITUDE\b/.test(t)) {
      const s = this.tool('get_aircraft_state');
      if (!s.ok) return `${cs}, radar contact lost.`;
      const alt: number | null = s.data.indicated_altitude_ft;
      return alt === null
        ? `${cs}, unable, altitude not available.`
        : `${cs}, I show you at ${spokenAltitude(alt)}.`;
    }
    const far = /\b(?:HOW FAR|DISTANCE)\b.*?\b(?:TO|FROM)\s+([A-Z0-9]{2,5})\b/.exec(t);
    if (far?.[1]) {
      const w = this.tool('get_waypoint_information', { ident: far[1] });
      if (!w.ok) return `${cs}, unable, ${far[1]} not found.`;
      if (w.data.distance_nm === undefined) return `${cs}, radar contact lost.`;
      const brg =
        w.data.bearing_mag_deg === null ? '' : `, bearing ${spokenHeading(w.data.bearing_mag_deg)}`;
      return `${cs}, ${w.data.ident} ${spokenMiles(w.data.distance_nm)}${brg}.`;
    }
    return `${cs}, say again.`;
  }
}
