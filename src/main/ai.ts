import { randomUUID } from 'node:crypto';
import type { MvaIndex } from '../core/mva/MvaIndex';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import WebSocket from 'ws';
import { BudgetGuard, type BudgetStatus } from '../core/ai/budget';
import { agedTelemetry, frequencyOwner, ownerForKhz } from '../core/ai/context';
import { AtcEngine } from '../core/atc/AtcEngine';
import { ATC_TOOLS } from '../core/ai/tools/atc';
import { spendTotals } from '../core/ai/ledger';
import { MockAiProvider } from '../core/ai/MockAiProvider';
import { OpenAIRealtimeProvider } from '../core/ai/OpenAIRealtimeProvider';
import { PricingTableSchema, type PricingTable } from '../core/ai/pricing';
import defaultPricing from '../core/ai/pricing.default.json';
import { ATC_INSTRUCTIONS } from '../core/ai/prompt';
import type {
  AiConnState,
  AiProvider,
  AtcAudioChunk,
  RealtimeSocket,
  TranscriptEntry,
} from '../core/ai/provider';
import { AiSession, type PlaybackState } from '../core/ai/session';
import { AiSettingsSchema, DEFAULT_AI_SETTINGS, type AiSettings } from '../core/ai/settings';
import { READ_TOOLS } from '../core/ai/tools/read';
import { ToolRouter } from '../core/ai/tools/router';
import type { ToolContext } from '../core/ai/tools/types';
import type { UsageRecord } from '../core/ai/usage';
import { PTT_COMMANDS } from '../core/sim/datarefs';
import type { TelemetryService } from '../core/telemetry/TelemetryService';
import { Emitter } from '../core/util/emitter';
import type { AiStatus, UsageSummary } from '../shared/ipc';
import type { FlightPlanStore } from './flightplan';
import type { FlightStateService } from './flightstate';
import type { NavDataManager } from './navdata';
import type { SecretStore } from './secrets';
import type { MetarStore } from './weather';
import { SettingsStore } from './settings';
import type { SqliteUsageLedger } from './usage-store';

// Hard session cap is 60 min (OPENAI_INTEGRATION §13): rotate after 50 min
// when the channel is quiet, and in any case by 57 min.
const ROTATE_AFTER_MS = 50 * 60_000;
const ROTATE_BY_MS = 57 * 60_000;
const MAX_RETRIES = 5;

/** Node `ws` behind the core RealtimeSocket interface. Headers stay in main. */
function wsSocket(url: string, headers: Record<string, string>): RealtimeSocket {
  const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000 });
  return {
    send: (d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(d);
    },
    close: (code, reason) => ws.close(code, reason),
    onOpen: (cb) => ws.on('open', cb),
    onMessage: (cb) => ws.on('message', (data) => cb(data.toString())),
    onClose: (cb) => ws.on('close', (code, reason) => cb(code, reason.toString())),
    onError: (cb) => ws.on('error', cb),
  };
}

export class AiService {
  readonly status = new Emitter<AiStatus>();
  readonly transcript = new Emitter<TranscriptEntry>();
  readonly audioOut = new Emitter<AtcAudioChunk>();
  readonly devLog = new Emitter<string>();
  /** Per-turn model context, written to the session log file only. */
  readonly trace = new Emitter<string>();

  private readonly settings: SettingsStore<AiSettings>;
  private pricing: PricingTable;
  private pricingIssue: string | null = null;
  private readonly guard: BudgetGuard;
  private provider: AiProvider | null = null;
  private session: AiSession | null = null;
  private router: ToolRouter | null = null;
  private conn: AiConnState = { kind: 'idle' };
  private wantConnected = false;
  private retries = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private offs: (() => void)[] = [];
  /** Outlives AI reconnects: clearances belong to the flight, not the socket. */
  private readonly atc: AtcEngine;
  private atcSig = '';

  constructor(
    private readonly deps: {
      settingsPath: string;
      pricingPath: string;
      secrets: SecretStore;
      ledger: SqliteUsageLedger;
      telemetry: TelemetryService;
      flightState: FlightStateService;
      flightPlans: FlightPlanStore;
      navdata: NavDataManager;
      staleAfterMs: () => number;
      metars: MetarStore;
      /** Imported FAA MVA charts (D-024). */
      mva: () => MvaIndex;
    },
  ) {
    this.settings = new SettingsStore(
      deps.settingsPath,
      AiSettingsSchema as never,
      DEFAULT_AI_SETTINGS,
    );
    this.pricing = this.loadPricing();
    this.guard = new BudgetGuard(this.settings.get().budget, () =>
      spendTotals(deps.ledger, this.currentSessionId(), Date.now()),
    );
    deps.telemetry.commands.on((c) => {
      if ((PTT_COMMANDS as readonly string[]).includes(c.name))
        this.session?.setPtt('xplane', c.active);
      // The window keys the microphone from the status (X-Plane PTT bypasses it).
      this.publish();
    });
    deps.telemetry.telemetry.on(() => this.session?.tick());
    const ctx = this.toolContext();
    this.atc = new AtcEngine({
      ...ctx,
      owner: () => {
        const o = frequencyOwner(ctx.nav(), ctx.telemetry()).owner;
        return o
          ? { facilityKey: o.facilityKey, name: o.name, role: o.role, airport: o.airport }
          : null;
      },
      metar: (icao) => deps.metars.get(icao),
      mva: () => deps.mva(),
      ownerOf: (khz, near) => {
        const nav = ctx.nav();
        const o = nav ? ownerForKhz(nav, khz, near) : null;
        return o
          ? { facilityKey: o.facilityKey, name: o.name, role: o.role, airport: o.airport }
          : null;
      },
    });
    deps.flightPlans.changed.on(() => this.resetAtc());
  }

  resetAtc(): AiStatus {
    this.atc.reset();
    this.devLog.emit('ATC clearances reset');
    this.publish();
    return this.statusView();
  }

  /** Publish when clearances change (tool calls happen inside provider turns). */
  private publishIfAtcChanged(): void {
    const sig = JSON.stringify(this.atc.view());
    if (sig !== this.atcSig) this.publish();
  }

  // ---- settings, pricing, budget -------------------------------------------

  getSettings(): AiSettings {
    return this.settings.get();
  }

  updateSettings(patch: unknown): AiSettings {
    const before = this.settings.get();
    const next = this.settings.update(patch);
    this.guard.setLimits(next.budget);
    const reconnect = ['provider', 'model', 'voice', 'transcriptionModel'] as const;
    if (this.wantConnected && reconnect.some((k) => before[k] !== next[k])) {
      this.disconnect();
      void this.connect();
    }
    this.publish();
    return next;
  }

  budget(): BudgetStatus {
    return this.guard.status();
  }

  usageSummary(): UsageSummary {
    const recent = this.deps.ledger.recent(50);
    const sid = this.currentSessionId();
    const sessionRows = sid ? recent.filter((r) => r.sessionId === sid) : [];
    const sessionTokens = sessionRows.reduce(
      (a, r) => ({
        audioIn: a.audioIn + r.tokens.audioIn,
        audioCached: a.audioCached + r.tokens.audioCached,
        textIn: a.textIn + r.tokens.textIn,
        textCached: a.textCached + r.tokens.textCached,
        audioOut: a.audioOut + r.tokens.audioOut,
        textOut: a.textOut + r.tokens.textOut,
      }),
      { audioIn: 0, audioCached: 0, textIn: 0, textCached: 0, audioOut: 0, textOut: 0 },
    );
    const opened = this.conn.kind === 'ready' ? this.conn.openedAtMs : null;
    const totals = spendTotals(this.deps.ledger, sid, Date.now());
    const hours = opened ? (Date.now() - opened) / 3_600_000 : 0;
    return {
      totals,
      sessionResponses: sessionRows.filter((r) => r.kind === 'response').length,
      sessionTokens,
      costPerHourUsd: hours > 0.05 ? totals.sessionUsd / hours : null,
      unpricedRecords: recent.filter((r) => !r.priced).length,
      pricingVersion: this.pricing.version,
      pricingIssue: this.pricingIssue,
      recent: recent.slice(0, 20),
      toolCalls: (this.router?.calls ?? []).slice(-20).reverse(),
    };
  }

  // ---- connection -----------------------------------------------------------

  async connect(): Promise<AiStatus> {
    this.wantConnected = true;
    this.retries = 0;
    await this.open();
    return this.statusView();
  }

  disconnect(): AiStatus {
    this.wantConnected = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.teardown('disconnected');
    this.publish();
    return this.statusView();
  }

  /** Push the current status (e.g. after the key changed). */
  refresh(): void {
    this.publish();
  }

  shutdown(): void {
    this.disconnect();
  }

  // ---- renderer inputs (validated in index.ts) ------------------------------

  setAppPtt(active: boolean): void {
    this.session?.setPtt('app', active);
  }

  pilotAudio(pcm16: Int16Array): void {
    this.session?.audio(pcm16);
  }

  playback(p: PlaybackState): void {
    this.session?.setPlayback(p);
  }

  sendText(text: string): string {
    if (!this.session) return 'not_connected';
    return this.session.sendText(text);
  }

  transcriptEntries(): TranscriptEntry[] {
    return this.session?.entries() ?? [];
  }

  statusView(): AiStatus {
    const s = this.settings.get();
    return {
      provider: s.provider,
      model: s.model,
      voice: s.voice,
      conn: this.conn,
      budget: this.guard.status(),
      keyed: this.session?.keyed() ?? false,
      lastError: this.lastError,
      key: this.deps.secrets.status(),
      atc: this.atc.view(),
    };
  }

  // ---- internals ------------------------------------------------------------

  private currentSessionId(): string | null {
    return this.conn.kind === 'ready' ? this.conn.sessionId : null;
  }

  private loadPricing(): PricingTable {
    const path = this.deps.pricingPath;
    try {
      // Seed an editable copy on first run; prices are data, not code.
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(defaultPricing, null, 2));
      }
    } catch {
      /* read-only userData: fall back to the bundled table */
    }
    try {
      if (existsSync(path)) {
        const r = PricingTableSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
        if (r.success) return r.data;
        this.pricingIssue = `pricing.json is invalid (${r.error.issues[0]?.message ?? 'schema'}); using the bundled table.`;
      }
    } catch {
      this.pricingIssue = 'pricing.json could not be read; using the bundled table.';
    }
    return PricingTableSchema.parse(defaultPricing);
  }

  private toolContext(): ToolContext {
    const d = this.deps;
    return {
      nowMs: () => Date.now(),
      telemetry: () => agedTelemetry(d.telemetry.latest, Date.now(), d.staleAfterMs()),
      flight: () => d.flightState.aiView(),
      plan: () => d.flightPlans.get().plan,
      nav: () => d.navdata.repository(),
      atc: () => this.atc,
    };
  }

  private build(s: AiSettings): AiProvider | string {
    const ctx = this.toolContext();
    this.router = new ToolRouter(
      [...READ_TOOLS, ...ATC_TOOLS],
      ctx,
      new Set(['read', 'mutation']),
      (line) => this.devLog.emit(line),
    );
    if (s.provider === 'mock') return new MockAiProvider(this.router, Date.now, randomUUID);
    if (s.provider !== 'openai') return 'AI is turned off in settings.';
    if (!this.deps.secrets.status().configured) return 'No OpenAI API key is saved.';
    if (!this.pricing.realtime[s.model])
      return `No price for ${s.model} in pricing.json; refusing to run unmetered.`;
    return new OpenAIRealtimeProvider({
      socket: wsSocket,
      apiKey: () => this.deps.secrets.read(),
      model: s.model,
      voice: s.voice,
      transcriptionModel: s.transcriptionModel,
      instructions: ATC_INSTRUCTIONS,
      router: this.router,
      pricing: () => this.pricing,
      gate: this.guard,
      nowMs: Date.now,
      newId: randomUUID,
    });
  }

  private async open(): Promise<void> {
    // Rotation or reconnect: ATC calls still queued go to the new session.
    const carried = this.session?.takeTasks() ?? [];
    this.teardown('reconnecting');
    const s = this.settings.get();
    if (s.provider === 'openai' && !this.guard.allows()) {
      this.lastError = this.guard.status().message;
      this.publish();
      return;
    }
    const p = this.build(s);
    if (typeof p === 'string') {
      this.lastError = p;
      this.conn = { kind: 'error', message: p };
      this.publish();
      return;
    }
    this.lastError = null;
    this.provider = p;
    this.session = new AiSession(p, this.toolContext(), randomUUID, this.deps.staleAfterMs());
    for (const { id: _id, ...t } of carried) this.session.enqueue(t);
    this.offs.push(
      p.state.on((st) => this.onState(st)),
      p.usage.on((u) => this.onUsage(u)),
      p.errors.on((e) => {
        this.lastError = e;
        this.devLog.emit(e);
        this.publish();
      }),
      p.audio.on((a) => this.audioOut.emit(a)),
      this.session.transcript.on((t) => this.transcript.emit(t)),
      this.session.trace.on((line) => this.trace.emit(line)),
      this.session.turn.on((t) => {
        this.devLog.emit(`turn: ${t.result}${t.facility ? ` (${t.facility})` : ''}`);
        if (t.result === 'sent' && this.lastError?.startsWith('No microphone audio')) {
          this.lastError = null;
          this.publish();
        }
        if (t.result === 'no_audio') {
          this.lastError =
            'No microphone audio arrived while push-to-talk was held; nothing was sent. Check the microphone shown under the PTT button and the macOS microphone permission.';
          this.publish();
        }
      }),
    );
    this.tickTimer = setInterval(() => {
      this.session?.tick();
      this.publishIfAtcChanged();
      const age = this.conn.kind === 'ready' ? Date.now() - this.conn.openedAtMs : 0;
      // Rotate at a quiet moment (nothing queued, nobody talking), at the latest near the cap.
      if (
        this.conn.kind === 'ready' &&
        !this.session?.keyed() &&
        ((age > ROTATE_AFTER_MS && this.session?.quiet()) || age > ROTATE_BY_MS)
      ) {
        this.devLog.emit('rotating the AI session before the 60-minute limit');
        void this.open();
      }
    }, 1000);
    await p.connect();
  }

  private onState(st: AiConnState): void {
    this.conn = st;
    if (st.kind === 'ready') this.retries = 0;
    if (st.kind === 'error') this.lastError = st.message;
    // Unexpected drop: retry with backoff. Setup errors (bad key) are not retried.
    if (
      st.kind === 'closed' &&
      this.wantConnected &&
      st.reason !== 'closed' &&
      this.retries < MAX_RETRIES
    ) {
      const delay = Math.min(30_000, 1000 * 2 ** this.retries++);
      this.devLog.emit(
        `AI connection lost (${st.reason}); retrying in ${Math.round(delay / 1000)} s`,
      );
      this.retryTimer = setTimeout(() => void this.open(), delay);
    }
    this.publish();
  }

  private onUsage(u: UsageRecord): void {
    this.deps.ledger.add(u);
    if (!u.priced) this.devLog.emit(`no price for ${u.model}; usage recorded at $0`);
    this.publish();
  }

  private teardown(_reason: string): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    for (const off of this.offs) off();
    this.offs = [];
    this.session?.dropTasks(); // never said: the engine cancels and re-plans them
    this.session?.dispose();
    this.session = null;
    this.provider?.close('closed');
    this.provider = null;
    this.conn = { kind: 'idle' };
  }

  private publish(): void {
    const v = this.statusView();
    this.atcSig = JSON.stringify(v.atc);
    this.status.emit(v);
  }
}
