import { afterEach, describe, expect, it, vi } from 'vitest';
import { XPlaneWebAdapter } from '../../src/core/sim/xplane/XPlaneWebAdapter';
import { OUTBOUND_WS_ALLOWLIST } from '../../src/core/sim/xplane/protocol';
import { DEFAULT_DATAREFS } from '../../src/core/sim/datarefs';
import type { RawFrame, SimConnectionState } from '../../src/core/sim/SimAdapter';
import { FakeXPlane } from '../helpers/fakeXPlane';

const allRefs = DEFAULT_DATAREFS.map((s) => ({ name: s.name, value_type: s.valueType }));

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}

let adapter: XPlaneWebAdapter | null = null;
afterEach(async () => {
  await adapter?.stop();
  adapter = null;
  vi.useRealTimers();
});

function make(
  server: FakeXPlane,
  extra: Partial<ConstructorParameters<typeof XPlaneWebAdapter>[0]> = {},
): XPlaneWebAdapter {
  adapter = new XPlaneWebAdapter({
    fetchImpl: server.fetch,
    wsFactory: server.wsFactory,
    maxBackoffMs: 20,
    noFlightPollMs: 20,
    ...extra,
  });
  return adapter;
}

describe('XPlaneWebAdapter', () => {
  it('resolves datarefs, subscribes, and emits merged frames', async () => {
    const server = new FakeXPlane(allRefs);
    const a = make(server);
    const states: SimConnectionState['kind'][] = [];
    const frames: RawFrame[] = [];
    a.onState((s) => states.push(s.kind));
    a.onFrame((f) => frames.push(f));
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    expect(states).toEqual(expect.arrayContaining(['connecting', 'resolving', 'streaming']));
    expect(a.diagnostics().resolved).toHaveLength(DEFAULT_DATAREFS.length);

    const sub = server.received.find((m) => m.type === 'dataref_subscribe_values');
    const gear = (sub?.params as { datarefs: { id: number; index?: number[] }[] }).datarefs.find(
      (d) => d.id === server.idOf('sim/flightmodel2/gear/deploy_ratio'),
    );
    expect(gear?.index).toEqual([0, 1, 2]);

    server.socket.push({
      type: 'dataref_update_values',
      data: {
        [server.idOf('sim/flightmodel/position/latitude')]: 30.07,
        [server.idOf('sim/aircraft/view/acf_ICAO')]: Buffer.from('PA28-161\0').toString('base64'),
      },
    });
    // X-Plane sends only changed values; keys may carry stray whitespace (docs example).
    server.socket.push({
      type: 'dataref_update_values',
      data: { [`${server.idOf('sim/flightmodel/position/longitude')} `]: -95.55 },
    });
    expect(frames).toHaveLength(2);
    expect(frames[1]?.values).toMatchObject({ lat: 30.07, lon: -95.55, acfIcao: 'PA28-161' });

    // X-Plane sends null for NaN floats (seen live): must not drop the other values.
    server.socket.push({
      type: 'dataref_update_values',
      data: {
        [server.idOf('sim/flightmodel/position/vh_ind_fpm')]: null,
        [server.idOf('sim/flightmodel/position/latitude')]: 30.08,
        [server.idOf('sim/flightmodel2/gear/deploy_ratio')]: [1, null, 1],
      },
    });
    expect(frames).toHaveLength(3);
    expect(frames[2]?.values.lat).toBe(30.08);
    expect(frames[2]?.values.vsFpm).toBeUndefined();
    expect(frames[2]?.values.gearDeploy).toEqual([1, Number.NaN, 1]);
  });

  it('is read-only: only GET requests and allowlisted WS message types', async () => {
    const server = new FakeXPlane(allRefs);
    const a = make(server);
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    expect([...a.httpMethods]).toEqual(['GET']);
    expect(server.httpRequests.every((r) => r.method === 'GET')).toBe(true);
    for (const t of a.sentTypes) expect(OUTBOUND_WS_ALLOWLIST.has(t)).toBe(true);
    for (const m of server.received) expect(OUTBOUND_WS_ALLOWLIST.has(m.type)).toBe(true);
    expect(OUTBOUND_WS_ALLOWLIST.has('dataref_set_values')).toBe(false);
    expect(OUTBOUND_WS_ALLOWLIST.has('command_set_is_active')).toBe(false);
  });

  it('reports connected-no-flight when the dataref list is empty, then streams once a flight loads', async () => {
    const server = new FakeXPlane(allRefs);
    server.flightLoaded = false;
    const a = make(server);
    a.start();
    await until(() => a.diagnostics().state.kind === 'connected-no-flight');
    server.flightLoaded = true;
    await until(() => a.diagnostics().state.kind === 'streaming');
  });

  it('marks missing optional datarefs and fails over required ones', async () => {
    const optionalMissing = new FakeXPlane(
      allRefs.filter((r) => r.name !== 'sim/cockpit2/radios/actuators/com2_power'),
    );
    const a = make(optionalMissing);
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    expect(a.diagnostics().missing).toEqual(['sim/cockpit2/radios/actuators/com2_power']);
    await a.stop();

    const requiredMissing = new FakeXPlane(
      allRefs.filter((r) => r.name !== 'sim/flightmodel/position/latitude'),
    );
    const b = make(requiredMissing);
    b.start();
    await until(
      () => b.diagnostics().state.kind === 'disconnected' && b.diagnostics().lastError !== null,
    );
    expect(b.diagnostics().lastError).toMatch(
      /required datarefs missing: sim\/flightmodel\/position\/latitude/,
    );
  });

  it('isolates datarefs whose subscription fails', async () => {
    const server = new FakeXPlane(allRefs);
    const bad = server.idOf('sim/cockpit2/autopilot/approach_status');
    server.failSubscribeIds.add(bad);
    const a = make(server);
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    expect(a.diagnostics().resolved.some((r) => r.id === bad)).toBe(false);
    expect(a.diagnostics().missing.join()).toMatch(/approach_status \(subscribe failed/);
  });

  it('reconnects and re-resolves IDs after the socket drops', async () => {
    const server = new FakeXPlane(allRefs);
    const a = make(server);
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    const resolvesBefore = server.httpRequests.filter((r) =>
      r.url.startsWith('/api/v3/datarefs?'),
    ).length;
    server.socket.drop();
    expect(a.diagnostics().state.kind).toBe('disconnected');
    await until(() => a.diagnostics().state.kind === 'streaming' && server.sockets.length === 2);
    const resolvesAfter = server.httpRequests.filter((r) =>
      r.url.startsWith('/api/v3/datarefs?'),
    ).length;
    expect(resolvesAfter).toBe(resolvesBefore * 2);
    expect(a.diagnostics().reconnects).toBe(1);
  });

  it('keeps retrying with backoff while X-Plane is unreachable', async () => {
    const server = new FakeXPlane(allRefs);
    server.reachable = false;
    const a = make(server);
    a.start();
    await until(() => a.diagnostics().reconnects >= 2);
    expect(a.diagnostics().state.kind).toBe('disconnected');
    expect(a.diagnostics().lastError).toMatch(/not reachable/);
    server.reachable = true;
    await until(() => a.diagnostics().state.kind === 'streaming');
  });

  it('emits PTT command press/release', async () => {
    const server = new FakeXPlane(allRefs);
    const a = make(server);
    const events: boolean[] = [];
    a.onCommand((c) => events.push(c.active));
    a.start();
    await until(() => a.diagnostics().state.kind === 'streaming');
    expect(server.received.some((m) => m.type === 'command_subscribe_is_active')).toBe(true);
    server.socket.push({ type: 'command_update_is_active', data: { '77': true } });
    server.socket.push({ type: 'command_update_is_active', data: { '77': false } });
    expect(events).toEqual([true, false]);
  });
});
