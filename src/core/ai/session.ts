import { spokenCallsign } from '../atc/phraseology';
import { GROUND_PHASES } from '../events/types';
import { Emitter } from '../util/emitter';
import { agedTelemetry, freqTag, frequencyOwner, radarTag, type FrequencyOwner } from './context';
import type { AiProvider, EndResult, TranscriptEntry, TurnContext } from './provider';
import { PttStateMachine, type PttSource } from './ptt';
import type { ToolContext } from './tools/types';

/** Engine-authored transmission waiting for a clear channel (ATC_ENGINE §6). */
export interface ControllerTask {
  id: string;
  reason: string;
  /** Facility that must be on the pilot's frequency. */
  facilityKey: string;
  facilityName: string;
  say: string;
  expiresAtMs: number;
  expectReadback?: boolean;
  clearanceId?: string;
  retryKey?: string;
}

export interface PlaybackState {
  itemId: string | null;
  playedMs: number;
  playing: boolean;
}

/** Quiet time after the pilot unkeys before ATC may start a proactive call. */
export const POST_PTT_QUIET_MS = 1500;
/** Airborne with no fresh telemetry for this long → "radar contact lost" (ATC_ENGINE §9). */
export const RADAR_LOST_AFTER_MS = 10_000;

/**
 * Orchestrates one AI conversation: PTT edges → provider turns with
 * [RADAR]/[FREQ] context, a half-duplex scheduler for ControllerTasks, and the
 * transcript. Pure: time, ids and the provider are injected.
 */
export class AiSession {
  readonly transcript = new Emitter<TranscriptEntry>();
  readonly turn = new Emitter<{ result: EndResult; facility: string | null }>();
  /** What the model was given each turn (context items, controller tasks), for the session log. */
  readonly trace = new Emitter<string>();
  private readonly ptt = new PttStateMachine();
  private readonly log: TranscriptEntry[] = [];
  private tasks: ControllerTask[] = [];
  private playback: PlaybackState = { itemId: null, playedMs: 0, playing: false };
  private lastUnkeyMs = -Infinity;
  private lastFreshMs: number | null = null;
  private wasAirborne = false;
  private radarLostAnnounced = false;
  private lastFacility: FrequencyOwner | null = null;
  private readonly offs: (() => void)[] = [];

  constructor(
    private readonly provider: AiProvider,
    private readonly ctx: ToolContext,
    private readonly newId: () => string,
    private readonly staleAfterMs = 3000,
  ) {
    this.offs.push(provider.transcript.on((e) => this.record(e)));
  }

  dispose(): void {
    for (const off of this.offs) off();
  }

  entries(): TranscriptEntry[] {
    return [...this.log];
  }

  keyed(): boolean {
    return this.ptt.isKeyed();
  }

  pending(): ControllerTask[] {
    return [...this.tasks];
  }

  /** Hand the queued tasks to a successor session (rotation); this one keeps none. */
  takeTasks(): ControllerTask[] {
    const t = this.tasks;
    this.tasks = [];
    return t;
  }

  /** Nothing in flight: channel clear, nothing queued. A session may rotate now. */
  quiet(): boolean {
    return this.tasks.length === 0 && this.channelClear(this.ctx.nowMs());
  }

  /** Disconnect: queued tasks will never be said. */
  dropTasks(): void {
    for (const t of this.takeTasks()) this.ctx.atc?.()?.taskDropped(t);
  }

  // ---- inputs ---------------------------------------------------------------

  setPtt(source: PttSource, active: boolean): void {
    const edge = this.ptt.set(source, active, this.ctx.nowMs());
    if (edge === 'down') this.keyDown();
    else if (edge === 'up') this.keyUp();
  }

  audio(pcm16: Int16Array): void {
    if (this.ptt.isKeyed()) this.provider.appendPilotAudio(pcm16);
  }

  setPlayback(p: PlaybackState): void {
    if (p.playing !== this.playback.playing) this.ctx.atc?.()?.noteAtcSpeech(p.playing);
    this.playback = p;
  }

  /** Typed pilot transmission (dev panel / mock). */
  sendText(text: string): EndResult {
    const ctx = this.turnContext();
    const r = this.provider.sendPilotText(text, ctx);
    if (r === 'sent') this.pilotTransmitted();
    this.turn.emit({ result: r, facility: ctx.facility });
    return r;
  }

  enqueue(task: Omit<ControllerTask, 'id'>): void {
    this.tasks.push({ ...task, id: this.newId() });
  }

  /** Call ~1 Hz and on each telemetry frame. */
  tick(): void {
    const now = this.ctx.nowMs();
    if (this.ptt.check(now) === 'up') this.keyUp();
    this.watchRadar(now);
    for (const d of this.ctx.atc?.()?.tick() ?? [])
      if (!this.tasks.some((t) => t.reason === d.reason)) this.enqueue(d);
    for (const t of this.tasks.filter((x) => x.expiresAtMs <= now))
      this.ctx.atc?.()?.taskDropped(t);
    this.tasks = this.tasks.filter((t) => t.expiresAtMs > now);
    const next = this.tasks[0];
    if (!next || !this.channelClear(now)) return;
    const { khz, owner } = frequencyOwner(this.ctx.nav(), this.ctx.telemetry());
    // Only transmit when the pilot is on that facility's frequency.
    if (!owner || owner.facilityKey !== next.facilityKey) return;
    this.tasks.shift();
    const ctx: TurnContext = {
      items: this.items(khz, owner),
      facility: owner.name,
      respond: true,
    };
    const text = `[CONTROLLER TASK] facility=${next.facilityName}; reason=${next.reason}; say: "${next.say}"; expect_readback=${next.expectReadback ? 'true' : 'false'}`;
    this.trace.emit(`task → ${text}`);
    const r = this.provider.requestControllerTransmission(text, ctx);
    if (r === 'sent') this.ctx.atc?.()?.taskDelivered(next);
    else this.ctx.atc?.()?.taskDropped(next);
    this.turn.emit({ result: r, facility: owner.name });
  }

  // ---- internals ------------------------------------------------------------

  private keyDown(): void {
    const p = this.playback;
    const played = p.playing && p.itemId ? { itemId: p.itemId, ms: p.playedMs } : null;
    this.provider.beginPilotTransmission(played);
  }

  private keyUp(): void {
    this.lastUnkeyMs = this.ctx.nowMs();
    const ctx = this.turnContext();
    this.trace.emit(`pilot turn context: ${ctx.items.slice(1).join(' | ')}`);
    const r = this.provider.endPilotTransmission(ctx);
    // Remember who the pilot is working, for proactive calls on that frequency.
    if (r === 'sent' && ctx.facility) {
      this.lastFacility = this.ownerNow();
      this.pilotTransmitted();
    }
    this.turn.emit({ result: r, facility: ctx.facility });
  }

  /**
   * The pilot answered: a "how do you read?" queued while it was still
   * talking (the timer ran out mid-readback) must not be said after it.
   */
  private pilotTransmitted(): void {
    this.ctx.atc?.()?.notePilotTransmission();
    this.tasks = this.tasks.filter((t) => t.reason !== 'readback_prompt');
  }

  private ownerNow(): FrequencyOwner | null {
    return frequencyOwner(this.ctx.nav(), this.ctx.telemetry()).owner;
  }

  private radar(): string {
    const f = this.ctx.flight();
    return radarTag({
      t: agedTelemetry(this.ctx.telemetry(), this.ctx.nowMs(), this.staleAfterMs),
      phase: f.phase,
      snapshot: f.snapshot,
      plan: this.ctx.plan(),
    });
  }

  private turnContext(): TurnContext {
    const { khz, owner } = frequencyOwner(this.ctx.nav(), this.ctx.telemetry());
    return {
      items: this.items(khz, owner),
      facility: owner?.name ?? null,
      respond: owner !== null,
    };
  }

  private items(khz: number | null, owner: FrequencyOwner | null): string[] {
    const atc = this.ctx.atc?.();
    return [this.radar(), freqTag(khz, owner), ...(atc ? [atc.stateTag()] : [])];
  }

  private channelClear(now: number): boolean {
    return (
      !this.ptt.isKeyed() && now - this.lastUnkeyMs >= POST_PTT_QUIET_MS && !this.playback.playing
    );
  }

  private watchRadar(now: number): void {
    const t = this.ctx.telemetry();
    const fresh = !!t && !t.quality.stale && now - t.t.epochMs < RADAR_LOST_AFTER_MS;
    if (fresh) {
      this.lastFreshMs = now;
      const phase = this.ctx.flight().phase;
      this.wasAirborne = phase !== null && !GROUND_PHASES.has(phase);
      this.radarLostAnnounced = false;
      return;
    }
    if (
      this.lastFreshMs !== null &&
      this.wasAirborne &&
      !this.radarLostAnnounced &&
      this.lastFacility &&
      now - this.lastFreshMs >= RADAR_LOST_AFTER_MS
    ) {
      this.radarLostAnnounced = true;
      const cs = this.ctx.plan()?.callsign ?? t?.aircraft.tailNumber ?? null;
      if (!cs) return;
      this.enqueue({
        reason: 'telemetry.stale',
        facilityKey: this.lastFacility.facilityKey,
        facilityName: this.lastFacility.name,
        say: `${spokenCallsign(cs)}, radar contact lost.`,
        expiresAtMs: now + 60_000,
      });
    }
  }

  private record(e: TranscriptEntry): void {
    const i = this.log.findIndex((x) => x.id === e.id);
    if (i >= 0) this.log[i] = e;
    else this.log.push(e);
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    this.transcript.emit(e);
  }
}
