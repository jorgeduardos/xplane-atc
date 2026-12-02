/**
 * Live DataRef probe (DATAREFS.md §Probe). Requires X-Plane running with a flight loaded.
 *
 *   npm run probe:datarefs -- [--host localhost] [--port 8086] [--seconds 30]
 *
 * Read-only: uses GET requests and *_subscribe_* WebSocket messages only.
 * Writes probe-report-<timestamp>.json in the working directory.
 */
import { writeFileSync } from 'node:fs';
import WebSocket from 'ws'; // not the global WebSocket: see XPlaneWebAdapter
import { DEFAULT_DATAREFS, PTT_COMMANDS } from '../src/core/sim/datarefs';
import { decodeDataString } from '../src/core/sim/xplane/protocol';

const args = process.argv.slice(2);
const arg = (name: string, def: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? (args[i + 1] as string) : def;
};
const host = arg('host', 'localhost');
const port = Number(arg('port', '8086'));
const seconds = Number(arg('seconds', '30'));
const base = `http://${host}:${port}`;

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(base + path, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, body };
}

interface RefReport {
  key: string;
  name: string;
  expectedType: string;
  required: boolean;
  unit: string;
  found: boolean;
  id?: number;
  actualType?: string;
  typeMatches?: boolean;
  updates: number;
  first?: unknown;
  last?: unknown;
  min?: number;
  max?: number;
}

async function main(): Promise<void> {
  console.log(`Probing X-Plane Web API at ${base} for ${seconds}s…`);
  const caps = await get('/api/capabilities').catch((e: unknown) => {
    console.error(`Cannot reach X-Plane: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  });
  let api = 'v1';
  if (caps.status === 200) {
    const versions = (caps.body as { api?: { versions?: string[] } }).api?.versions ?? [];
    api = versions.includes('v3') ? 'v3' : versions.includes('v2') ? 'v2' : 'v1';
  }
  console.log('capabilities:', JSON.stringify(caps.body), '→ using', api);

  const count = await get(`/api/${api}/datarefs/count`);
  console.log('dataref count:', JSON.stringify(count.body));
  if ((count.body as { data?: number }).data === 0) {
    console.error('No flight loaded (dataref list is empty). Load a flight and retry.');
    process.exit(3);
  }

  const reports: RefReport[] = [];
  for (const spec of DEFAULT_DATAREFS) {
    const r: RefReport = {
      key: spec.key,
      name: spec.name,
      expectedType: spec.valueType,
      required: spec.required,
      unit: spec.unit,
      found: false,
      updates: 0,
    };
    const res = await get(
      `/api/${api}/datarefs?filter[name]=${encodeURIComponent(spec.name)}&fields=id,name,value_type`,
    );
    const hit =
      res.status === 200
        ? (res.body as { data: { id: number; name: string; value_type: string }[] }).data.find(
            (d) => d.name === spec.name,
          )
        : undefined;
    if (hit) {
      r.found = true;
      r.id = hit.id;
      r.actualType = hit.value_type;
      r.typeMatches = hit.value_type === spec.valueType;
    }
    reports.push(r);
  }

  const cmdIds = new Map<number, string>();
  if (api !== 'v1') {
    for (const name of PTT_COMMANDS) {
      const res = await get(
        `/api/${api}/commands?filter[name]=${encodeURIComponent(name)}&fields=id,name`,
      );
      const hit =
        res.status === 200
          ? (res.body as { data: { id: number; name: string }[] }).data.find((c) => c.name === name)
          : undefined;
      if (hit) cmdIds.set(hit.id, name);
    }
  }

  const byId = new Map(reports.filter((r) => r.id !== undefined).map((r) => [r.id as number, r]));
  const cmdEvents: { name: string; active: boolean; tMs: number }[] = [];
  const t0 = performance.now();
  let messages = 0;

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${port}/api/${api}`);
    let reqId = 1;
    ws.onerror = () => reject(new Error('websocket error'));
    ws.onopen = () => {
      const datarefs = reports
        .filter((r) => r.id !== undefined)
        .map((r) => {
          const spec = DEFAULT_DATAREFS.find((s) => s.key === r.key);
          return spec?.index ? { id: r.id, index: [...spec.index] } : { id: r.id };
        });
      ws.send(
        JSON.stringify({ req_id: reqId++, type: 'dataref_subscribe_values', params: { datarefs } }),
      );
      if (cmdIds.size > 0) {
        ws.send(
          JSON.stringify({
            req_id: reqId++,
            type: 'command_subscribe_is_active',
            params: { commands: [...cmdIds.keys()].map((id) => ({ id })) },
          }),
        );
        console.log(
          `Press your PTT button (bound to ${[...cmdIds.values()].join(' / ')}) during the probe to measure it.`,
        );
      }
      setTimeout(() => {
        ws.close();
        resolve();
      }, seconds * 1000);
    };
    ws.onmessage = (ev) => {
      messages++;
      const msg = JSON.parse(String(ev.data)) as {
        type: string;
        data?: Record<string, unknown>;
        success?: boolean;
        error_code?: string;
      };
      if (msg.type === 'result' && msg.success === false)
        console.warn('subscription error:', msg.error_code);
      if (msg.type === 'dataref_update_values' && msg.data) {
        for (const [id, value] of Object.entries(msg.data)) {
          const r = byId.get(Number(id.trim()));
          if (!r) continue;
          const v = r.actualType === 'data' ? decodeDataString(value) : value;
          r.updates++;
          if (r.first === undefined) r.first = v;
          r.last = v;
          const n =
            typeof v === 'number'
              ? v
              : Array.isArray(v) && typeof v[0] === 'number'
                ? (v[0] as number)
                : null;
          if (n !== null) {
            r.min = r.min === undefined ? n : Math.min(r.min, n);
            r.max = r.max === undefined ? n : Math.max(r.max, n);
          }
        }
      }
      if (msg.type === 'command_update_is_active' && msg.data) {
        for (const [id, active] of Object.entries(msg.data)) {
          const name = cmdIds.get(Number(id.trim()));
          if (name)
            cmdEvents.push({
              name,
              active: Boolean(active),
              tMs: Math.round(performance.now() - t0),
            });
        }
      }
    };
  });

  const elapsed = (performance.now() - t0) / 1000;
  const report = {
    probedAt: new Date().toISOString(),
    endpoint: base,
    api,
    capabilities: caps.body,
    datarefCount: count.body,
    wsMessages: messages,
    wsMessageRateHz: Math.round((messages / elapsed) * 10) / 10,
    datarefs: reports.map((r) => ({
      ...r,
      ratePerSec: Math.round((r.updates / elapsed) * 10) / 10,
    })),
    commands: {
      resolved: Object.fromEntries([...cmdIds].map(([id, n]) => [n, id])),
      events: cmdEvents,
    },
  };
  const file = `probe-report-${report.probedAt.replace(/[:.]/g, '-')}.json`;
  writeFileSync(file, JSON.stringify(report, null, 2));

  const missing = reports.filter((r) => !r.found);
  const mismatched = reports.filter((r) => r.found && !r.typeMatches);
  const silent = reports.filter((r) => r.found && r.updates === 0);
  console.log(
    `\nResolved ${reports.length - missing.length}/${reports.length} datarefs, ${messages} WS messages (${report.wsMessageRateHz} Hz)`,
  );
  if (missing.length)
    console.log(
      'MISSING:',
      missing.map((r) => `${r.name}${r.required ? ' (REQUIRED)' : ''}`).join('\n  '),
    );
  if (mismatched.length)
    console.log(
      'TYPE MISMATCH:',
      mismatched
        .map((r) => `${r.name}: expected ${r.expectedType}, got ${r.actualType}`)
        .join('\n  '),
    );
  if (silent.length) console.log('NO UPDATES:', silent.map((r) => r.name).join('\n  '));
  console.log('PTT events:', cmdEvents.length ? JSON.stringify(cmdEvents) : 'none');
  console.log(`\nReport: ${file}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
