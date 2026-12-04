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
    const reply = this.answer(clean, ctx.items);
    if (reply) this.emit('atc', reply, ctx.facility); // empty: correct readback, no reply needed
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

  /** Speak a clearance tool result: its exact `say`, or "unable". */
  private spoken(r: { ok: boolean; data?: any }, cs: string): string {
    return r.ok && typeof r.data?.say === 'string' ? r.data.say : `${cs}, unable.`;
  }

  private answer(text: string, items: string[] = []): string {
    const cs = this.callsign();
    const t = text.toUpperCase();
    if (
      /\bMISSED APPROACH\b|\bGOING MISSED\b|\bGOING AROUND\b|\bGO AROUND\b/.test(t) &&
      !/\bFLY\b/.test(t)
    )
      return this.spoken(this.tool('report_missed_approach'), cs);
    const vec =
      /\bREQUEST(?:ING)?\s+VECTORS\b(?:\s+(?:FOR|TO)\s+(?:THE\s+)?(.*?))?(?:\s+APPROACH)?\s*$/.exec(
        t,
      );
    if (vec) {
      const which = vec[1] && !/^FINAL\b/.test(vec[1]) ? vec[1].trim() : null;
      return this.spoken(this.tool('vectors_to_final', which ? { approach: which } : {}), cs);
    }
    const appr =
      /\bREQUEST(?:ING)?\s+(?:THE\s+)?((?:RNAV|GPS|ILS|LOC|LOCALIZER|VOR|NDB)\b[A-Z0-9 ]*?)(?:\s+APPROACH)?\s*$/.exec(
        t,
      );
    if (appr?.[1])
      return this.spoken(this.tool('clear_approach', { approach: appr[1].trim() }), cs);
    if (/\bREQUEST(?:ING)?\s+(?:THE\s+)?APPROACH\b/.test(t))
      return this.spoken(this.tool('clear_approach', {}), cs);
    if (items.some((i) => i.includes('call clear_to_land')) && !/\bCLEARED\b|\d{3}\.\d/.test(t))
      return this.spoken(this.tool('clear_to_land'), cs);
    if (/READY FOR (?:DEPARTURE|TAKEOFF)|READY TO GO/.test(t))
      return this.spoken(this.tool('clear_for_takeoff'), cs);
    if (
      /\b(?:FULL STOP|LANDING|INBOUND|ON FINAL|CLEARED TO LAND)\b/.test(t) &&
      !/\bRUNWAY\s+\d/.test(t)
    )
      return this.spoken(this.tool('clear_to_land'), cs);
    if (/\bCLEARANCE\b|READY TO COPY|\bIFR TO\b/.test(t))
      return this.spoken(this.tool('issue_ifr_clearance'), cs);
    const direct = /\bREQUEST(?:ING)? DIRECT\s+([A-Z0-9]{2,7})\b/.exec(t);
    if (direct?.[1]) return this.spoken(this.tool('clear_direct', { fix: direct[1] }), cs);
    const alt = /\bREQUEST(?:ING)?\b.*?\b(\d{4,5})\b/.exec(t);
    if (alt?.[1])
      return this.spoken(this.tool('assign_altitude', { altitude_ft: Number(alt[1]) }), cs);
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
    // Check-in after a handoff: the engine put the reply in [ATC STATE].
    // Pilot still calling the facility that handed it off: repeat the handoff.
    const repeat = items.map((i) => /if it calls you, reply: "([^"]+)"/.exec(i)?.[1]).find(Boolean);
    if (repeat && !/\d{3}\.\d/.test(t)) return repeat;
    const checkIn = items
      .map((i) => /on check-in reply exactly: "([^"]+)"/.exec(i)?.[1])
      .find(Boolean);
    if (checkIn && !/\bSQUAWK\b|\bMAINTAIN\b|\d{3}\.\d/.test(t)) return checkIn;
    const rb = this.readback(t);
    if (rb) {
      const r = this.tool('record_pilot_readback', { ...rb, transcript: text.slice(0, 300) });
      if (r.ok && r.data.result !== 'nothing_pending') return r.data.say ?? '';
    }
    return `${cs}, say again.`;
  }

  /** Typed readback: digits only ("maintain 3000, 119.7, squawk 4521"). */
  private readback(t: string): Record<string, unknown> | null {
    const altitude = /\bMAINTAIN\s+(\d{3,5})\b/.exec(t)?.[1];
    const squawk = /\bSQUAWK\s+(\d{4})\b/.exec(t)?.[1];
    const freq = /\b(1[1-3]\d\.\d{1,3})\b/.exec(t)?.[1];
    const fix = /\bDIRECT\s+([A-Z0-9]{2,7})\b/.exec(t)?.[1];
    const approach = /\bCLEARED\s+((?:RNAV|GPS|ILS|LOC|VOR|NDB)\b[A-Z0-9 ]*?)\s+APPROACH\b/.exec(
      t,
    )?.[1];
    const runway = approach ? undefined : /\bRUNWAY\s+(\d{1,2}[LRC]?)\b/.exec(t)?.[1];
    const heading = /\bHEADING\s+(\d{1,3})\b/.exec(t)?.[1];
    if (!altitude && !squawk && !freq && !fix && !runway && !approach && !heading) return null;
    return {
      altitude_ft: altitude ? Number(altitude) : null,
      squawk: squawk ?? null,
      frequency_mhz: freq ? Number(freq) : null,
      fix: fix ?? null,
      runway: runway ?? null,
      approach: approach ?? null,
      heading_deg: heading ? Number(heading) : null,
    };
  }
}
