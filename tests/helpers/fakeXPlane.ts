import type { WsLike } from '../../src/core/sim/xplane/XPlaneWebAdapter';

/** In-memory fake of the X-Plane Web API (REST + WS) for adapter tests. */
export class FakeXPlane {
  datarefs = new Map<string, { id: number; value_type: string }>();
  commands = new Map<string, number>();
  flightLoaded = true;
  reachable = true;
  failSubscribeIds = new Set<number>();
  sockets: FakeSocket[] = [];
  received: { type: string; params: unknown }[] = [];
  httpRequests: { method: string; url: string }[] = [];

  constructor(names: { name: string; value_type: string }[]) {
    let id = 1000;
    for (const n of names) this.datarefs.set(n.name, { id: id++, value_type: n.value_type });
    this.commands.set('sim/operation/contact_atc_ptt', 77);
  }

  idOf(name: string): number {
    const d = this.datarefs.get(name);
    if (!d) throw new Error(`no dataref ${name}`);
    return d.id;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    this.httpRequests.push({ method: init?.method ?? 'GET', url: url.pathname + url.search });
    if (!this.reachable) throw new TypeError('fetch failed');
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const p = url.pathname;
    if (p === '/api/capabilities')
      return json(200, { api: { versions: ['v1', 'v2', 'v3'] }, 'x-plane': { version: '12.4.4' } });
    if (p === '/api/v3/datarefs/count')
      return json(200, { data: this.flightLoaded ? this.datarefs.size : 0 });
    if (p === '/api/v3/datarefs') {
      const name = url.searchParams.get('filter[name]') ?? '';
      const d = this.datarefs.get(name);
      if (!d) return json(404, { error_code: 'invalid_dataref_name', error_message: name });
      return json(200, { data: [{ id: d.id, name, value_type: d.value_type }] });
    }
    if (p === '/api/v3/commands') {
      const name = url.searchParams.get('filter[name]') ?? '';
      const id = this.commands.get(name);
      if (id === undefined) return json(404, { error_code: 'invalid_command_name' });
      return json(200, { data: [{ id, name, description: '' }] });
    }
    return json(404, { error_code: 'not_found' });
  };

  wsFactory = (url: string): WsLike => {
    const s = new FakeSocket(this, url);
    this.sockets.push(s);
    queueMicrotask(() => s.onopen?.({}));
    return s;
  };

  get socket(): FakeSocket {
    const s = this.sockets[this.sockets.length - 1];
    if (!s) throw new Error('no socket');
    return s;
  }
}

export class FakeSocket implements WsLike {
  readyState = 1;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(
    private readonly server: FakeXPlane,
    readonly url: string,
  ) {}

  send(data: string): void {
    const msg = JSON.parse(data) as {
      req_id: number;
      type: string;
      params: { datarefs?: { id: number }[] };
    };
    this.server.received.push({ type: msg.type, params: msg.params });
    const failed = (msg.params.datarefs ?? []).some((d) => this.server.failSubscribeIds.has(d.id));
    queueMicrotask(() =>
      this.push(
        failed
          ? { type: 'result', req_id: msg.req_id, success: false, error_code: 'invalid_dataref_id' }
          : { type: 'result', req_id: msg.req_id, success: true },
      ),
    );
  }

  push(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  /** Simulate the server dropping the connection. */
  drop(): void {
    this.close(1006, 'abnormal');
  }
}
