import WebSocket from 'ws';
import { Emitter } from '../../util/emitter';
import { DEFAULT_DATAREFS, PTT_COMMANDS, type DataRefSpec, type RawKey } from '../datarefs';
import type {
  AdapterDiagnostics,
  CommandEvent,
  RawFrame,
  RawValue,
  ResolvedRef,
  SimAdapter,
  SimConnectionState,
  Unsubscribe,
} from '../SimAdapter';
import {
  CapabilitiesSchema,
  CommandListSchema,
  CountSchema,
  DataRefListSchema,
  OUTBOUND_WS_ALLOWLIST,
  WsInboundSchema,
  decodeDataString,
  type WsOutbound,
} from './protocol';

/** Minimal WebSocket surface (browser/Node global WebSocket compatible). */
export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}
export type WsFactory = (url: string) => WsLike;

export interface XPlaneWebAdapterOptions {
  host?: string;
  port?: number;
  specs?: readonly DataRefSpec[];
  commands?: readonly string[];
  fetchImpl?: typeof fetch;
  wsFactory?: WsFactory;
  now?: () => number;
  /** ms between "no flight loaded" polls. */
  noFlightPollMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
}

const WS_OPEN = 1;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
  }
}

/**
 * Read-only adapter for the X-Plane 12 local Web API (REST + WebSocket).
 * Lifecycle: disconnected → connecting → connected-no-flight → resolving → streaming.
 * IDs are re-resolved on every (re)connect because they are only stable per sim session.
 */
export class XPlaneWebAdapter implements SimAdapter {
  readonly id = 'xplane-web' as const;

  private readonly host: string;
  private readonly port: number;
  private readonly specs: readonly DataRefSpec[];
  private readonly commandNames: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: WsFactory;
  private readonly now: () => number;
  private readonly noFlightPollMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;

  private readonly stateEmitter = new Emitter<SimConnectionState>();
  private readonly frameEmitter = new Emitter<RawFrame>();
  private readonly commandEmitter = new Emitter<CommandEvent>();

  private state: SimConnectionState = { kind: 'disconnected' };
  private running = false;
  private ws: WsLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private reqId = 1;
  private readonly pending = new Map<number, { resolve: (ok: boolean, err?: string) => void }>();

  private resolved: ResolvedRef[] = [];
  private missing: string[] = [];
  private idToKey = new Map<number, ResolvedRef>();
  private cmdIdToName = new Map<number, string>();
  private values: Partial<Record<RawKey, RawValue>> = {};
  private framesReceived = 0;
  private lastFrameMonoMs: number | null = null;
  private reconnects = 0;
  private lastError: string | null = null;
  private simVersion: string | null = null;
  private apiVersion = 'v1';
  /** Every outbound WS message type actually sent (for the read-only test). */
  readonly sentTypes = new Set<string>();
  /** Every HTTP method actually used (for the read-only test). */
  readonly httpMethods = new Set<string>();

  constructor(opts: XPlaneWebAdapterOptions = {}) {
    this.host = opts.host ?? 'localhost';
    this.port = opts.port ?? 8086;
    this.specs = opts.specs ?? DEFAULT_DATAREFS;
    this.commandNames = opts.commands ?? PTT_COMMANDS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    // Use the `ws` package, NOT Node's global WebSocket: the global one shares
    // undici's keep-alive pool with fetch, so the upgrade request is sent on a
    // connection that already served REST calls, and X-Plane's server (drogon)
    // refuses to upgrade it (verified live on 12.4.4, 2026-12-02).
    this.wsFactory = opts.wsFactory ?? ((url) => new WebSocket(url) as unknown as WsLike);
    this.now = opts.now ?? (() => performance.now());
    this.noFlightPollMs = opts.noFlightPollMs ?? 3000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 10_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 4000;
  }

  // ---- public API -------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.closeSocket();
    this.setState({ kind: 'disconnected', reason: 'stopped' });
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
      resolved: [...this.resolved],
      missing: [...this.missing],
      framesReceived: this.framesReceived,
      lastFrameMonoMs: this.lastFrameMonoMs,
      reconnects: this.reconnects,
      lastError: this.lastError,
    };
  }

  // ---- connection lifecycle ---------------------------------------------

  private get baseHttp(): string {
    return `http://${this.host}:${this.port}`;
  }

  private setState(s: SimConnectionState): void {
    this.state = s;
    this.stateEmitter.emit(s);
  }

  private scheduleReconnect(reason: string): void {
    this.closeSocket();
    if (!this.running) return;
    const base = Math.min(this.maxBackoffMs, 500 * 2 ** this.attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.attempt += 1;
    this.lastError = reason;
    this.setState({ kind: 'disconnected', reason, retryInMs: delay });
    this.timer = setTimeout(() => {
      this.reconnects += 1;
      void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    this.setState({ kind: 'connecting' });
    try {
      await this.discoverVersion();

      const count = CountSchema.parse(await this.getJson(`/api/${this.apiVersion}/datarefs/count`));
      if (count.data === 0) {
        // Web API is up but no flight is loaded: dataref list is empty.
        this.attempt = 0;
        this.setState({ kind: 'connected-no-flight', simVersion: this.simVersion });
        this.timer = setTimeout(() => void this.connect(), this.noFlightPollMs);
        return;
      }

      this.setState({ kind: 'resolving' });
      await this.resolveDataRefs();
      const requiredMissing = this.specs.filter((s) => s.required && this.missing.includes(s.name));
      if (requiredMissing.length > 0) {
        throw new Error(
          `required datarefs missing: ${requiredMissing.map((s) => s.name).join(', ')}`,
        );
      }
      if (this.apiVersion !== 'v1') await this.resolveCommands();

      await this.openSocket();
      this.attempt = 0;
      this.setState({
        kind: 'streaming',
        simVersion: this.simVersion,
        apiVersion: this.apiVersion,
      });
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : String(err));
    }
  }

  private async discoverVersion(): Promise<void> {
    try {
      const caps = CapabilitiesSchema.parse(await this.getJson('/api/capabilities'));
      const v = caps.api.versions;
      this.apiVersion = v.includes('v3') ? 'v3' : v.includes('v2') ? 'v2' : 'v1';
      this.simVersion = caps['x-plane']?.version ?? null;
    } catch (err) {
      // /api/capabilities exists from 12.1.4 (v2). A 404 means a v1-only sim.
      if (err instanceof HttpError && err.status === 404) {
        this.apiVersion = 'v1';
        this.simVersion = null;
        return;
      }
      throw err;
    }
  }

  private async resolveDataRefs(): Promise<void> {
    const resolved: ResolvedRef[] = [];
    const missing: string[] = [];
    // Unknown names make the whole filtered request 404, so resolve individually.
    await mapLimit(this.specs, 8, async (spec) => {
      try {
        const q = `filter[name]=${encodeURIComponent(spec.name)}&fields=id,name,value_type`;
        const list = DataRefListSchema.parse(
          await this.getJson(`/api/${this.apiVersion}/datarefs?${q}`),
        );
        const hit = list.data.find((d) => d.name === spec.name);
        if (!hit) {
          missing.push(spec.name);
          return;
        }
        resolved.push({
          key: spec.key,
          name: spec.name,
          id: hit.id,
          valueType: hit.value_type,
          typeMatches: hit.value_type === spec.valueType,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) missing.push(spec.name);
        else throw err;
      }
    });
    this.resolved = resolved;
    this.missing = missing;
    this.idToKey = new Map(resolved.map((r) => [r.id, r]));
  }

  private async resolveCommands(): Promise<void> {
    this.cmdIdToName = new Map();
    for (const name of this.commandNames) {
      try {
        const q = `filter[name]=${encodeURIComponent(name)}&fields=id,name`;
        const list = CommandListSchema.parse(
          await this.getJson(`/api/${this.apiVersion}/commands?${q}`),
        );
        const hit = list.data.find((c) => c.name === name && c.id !== 0);
        if (hit) this.cmdIdToName.set(hit.id, hit.name);
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
    }
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = `ws://${this.host}:${this.port}/api/${this.apiVersion}`;
      const ws = this.wsFactory(url);
      this.ws = ws;
      this.values = {};
      let opened = false;

      ws.onopen = () => {
        opened = true;
        void this.subscribeAll()
          .then(resolve)
          .catch((e: unknown) => reject(e instanceof Error ? e : new Error(String(e))));
      };
      ws.onmessage = (ev) => this.handleMessage(ev.data);
      ws.onerror = () => {
        if (!opened) reject(new Error(`websocket error connecting to ${url}`));
      };
      ws.onclose = (ev) => {
        this.failPending('socket closed');
        if (this.ws !== ws) return;
        this.ws = null;
        if (!opened) reject(new Error(`websocket closed before open (${ev.code ?? '?'})`));
        else
          this.scheduleReconnect(
            `websocket closed (${ev.code ?? '?'}${ev.reason ? `: ${ev.reason}` : ''})`,
          );
      };
    });
  }

  private async subscribeAll(): Promise<void> {
    const refs = this.resolved.map((r) => {
      const spec = this.specs.find((s) => s.key === r.key);
      return spec?.index ? { id: r.id, index: [...spec.index] } : { id: r.id };
    });
    const ok = await this.request('dataref_subscribe_values', { datarefs: refs });
    if (!ok.success) {
      // A failed subscription fails every ref in the request: isolate the bad ones.
      const good: ResolvedRef[] = [];
      for (let i = 0; i < refs.length; i++) {
        const r = await this.request('dataref_subscribe_values', { datarefs: [refs[i]] });
        const res = this.resolved[i];
        if (!res) continue;
        if (r.success) good.push(res);
        else this.missing.push(`${res.name} (subscribe failed: ${r.error ?? 'unknown'})`);
      }
      this.resolved = good;
      this.idToKey = new Map(good.map((r) => [r.id, r]));
    }
    if (this.cmdIdToName.size > 0) {
      const commands = [...this.cmdIdToName.keys()].map((id) => ({ id }));
      const r = await this.request('command_subscribe_is_active', { commands });
      if (!r.success) this.lastError = `command subscribe failed: ${r.error ?? 'unknown'}`;
    }
  }

  // ---- messaging --------------------------------------------------------

  private send(msg: WsOutbound): void {
    if (!OUTBOUND_WS_ALLOWLIST.has(msg.type)) {
      throw new Error(`refusing to send non-allowlisted message type: ${msg.type}`);
    }
    if (!this.ws || this.ws.readyState !== WS_OPEN) throw new Error('websocket not open');
    this.sentTypes.add(msg.type);
    this.ws.send(JSON.stringify(msg));
  }

  private request(
    type: string,
    params: Record<string, unknown>,
  ): Promise<{ success: boolean; error?: string }> {
    const req_id = this.reqId++;
    if (this.reqId > 2_147_483_647) this.reqId = 1;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(req_id);
        reject(new Error(`timeout waiting for result of ${type}`));
      }, this.requestTimeoutMs);
      this.pending.set(req_id, {
        resolve: (success, error) => {
          clearTimeout(t);
          resolve(error === undefined ? { success } : { success, error });
        },
      });
      try {
        this.send({ req_id, type, params });
      } catch (e) {
        clearTimeout(t);
        this.pending.delete(req_id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private failPending(reason: string): void {
    for (const p of this.pending.values()) p.resolve(false, reason);
    this.pending.clear();
  }

  private handleMessage(raw: unknown): void {
    let json: unknown;
    try {
      json = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      this.lastError = 'unparseable websocket message';
      return;
    }
    const parsed = WsInboundSchema.safeParse(json);
    if (!parsed.success) return; // unknown message types are ignored
    const msg = parsed.data;
    switch (msg.type) {
      case 'result': {
        if (msg.req_id === undefined) {
          this.lastError = msg.error_code ?? 'result without req_id';
          return;
        }
        const p = this.pending.get(msg.req_id);
        if (p) {
          this.pending.delete(msg.req_id);
          p.resolve(msg.success, msg.success ? undefined : (msg.error_code ?? 'error'));
        }
        return;
      }
      case 'dataref_update_values': {
        for (const [idStr, value] of Object.entries(msg.data)) {
          const ref = this.idToKey.get(Number(idStr.trim()));
          if (!ref) continue;
          if (ref.valueType === 'data') {
            const s = decodeDataString(value);
            if (s !== null) this.values[ref.key] = s;
            else delete this.values[ref.key];
          } else if (value === null || typeof value === 'string') {
            delete this.values[ref.key]; // non-finite or unexpected: treat as unavailable
          } else if (Array.isArray(value)) {
            this.values[ref.key] = value.map((x) => (x === null ? Number.NaN : x));
          } else {
            this.values[ref.key] = value;
          }
        }
        const monoMs = this.now();
        this.framesReceived += 1;
        this.lastFrameMonoMs = monoMs;
        this.frameEmitter.emit({ monoMs, epochMs: Date.now(), values: { ...this.values } });
        return;
      }
      case 'command_update_is_active': {
        const monoMs = this.now();
        for (const [idStr, active] of Object.entries(msg.data)) {
          const name = this.cmdIdToName.get(Number(idStr.trim()));
          if (name) this.commandEmitter.emit({ name, active, monoMs });
        }
        return;
      }
    }
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.failPending('socket closed');
    if (ws) {
      try {
        ws.close(1000, 'client closing');
      } catch {
        /* ignore */
      }
    }
  }

  private async getJson(path: string): Promise<unknown> {
    this.httpMethods.add('GET');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.requestTimeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseHttp}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, text);
      return JSON.parse(text) as unknown;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof Error && err.name === 'AbortError')
        throw new Error(`timeout: GET ${path}`);
      throw new Error(
        `X-Plane not reachable at ${this.baseHttp} (${err instanceof Error ? err.message : String(err)})`,
      );
    } finally {
      clearTimeout(t);
    }
  }
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
