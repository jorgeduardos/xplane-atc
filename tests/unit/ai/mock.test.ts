import { describe, expect, it } from 'vitest';
import { MockAiProvider } from '../../../src/core/ai/MockAiProvider';
import type { TranscriptEntry } from '../../../src/core/ai/provider';
import { READ_TOOLS } from '../../../src/core/ai/tools/read';
import { ToolRouter } from '../../../src/core/ai/tools/router';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

function mock(t: NormalizedTelemetry | null) {
  let id = 0;
  const router = new ToolRouter(READ_TOOLS, {
    nowMs: () => 0,
    telemetry: () => t,
    flight: () => ({ phase: null, snapshot: null }),
    plan: () => PLAN,
    nav: () => null,
  });
  const p = new MockAiProvider(
    router,
    () => 0,
    () => `m${++id}`,
  );
  const out: TranscriptEntry[] = [];
  p.transcript.on((e) => out.push(e));
  return { p, out, router };
}
const CTX = { items: [], facility: 'SYNTH APP', respond: true };
const t = (stale = false): NormalizedTelemetry => {
  const f = frame({
    seq: 1,
    mono: 0,
    pos: { lat: -30, lon: -20 },
    alt: 3020,
    agl: 3000,
    vs: 0,
    hdg: 90,
    gs: 100,
    onGround: false,
    paused: false,
    stale,
    com1: 125000,
    code: '1200',
    mode: 'alt',
  });
  return { ...f, aircraft: { ...f.aircraft, tailNumber: 'N12345' } };
};

describe('MockAiProvider', () => {
  it('answers "say altitude" from the aircraft-state tool in FAA spoken form', async () => {
    const m = mock(t());
    await m.p.connect();
    expect(m.p.sendPilotText('Approach, N12345, say altitude', CTX)).toBe('sent');
    expect(m.out.map((e) => [e.role, e.text])).toEqual([
      ['pilot', 'Approach, N12345, say altitude'],
      ['atc', 'November one two three four five, I show you at three thousand.'],
    ]);
    expect(m.router.calls.map((c) => c.name)).toContain('get_aircraft_state');
  });

  it('stays honest when telemetry is stale', async () => {
    const m = mock(t(true));
    await m.p.connect();
    m.p.sendPilotText('say altitude', CTX);
    // callsign falls back to the flight plan (synthetic PLAN)
    expect(m.out.at(-1)!.text).toMatch(/radar contact lost\.$/);
  });

  it('is silent when no facility is on the frequency', async () => {
    const m = mock(t());
    await m.p.connect();
    expect(m.p.sendPilotText('say altitude', { ...CTX, respond: false })).toBe('note_only');
    expect(m.out.map((e) => e.role)).toEqual(['pilot']);
  });

  it('speaks controller tasks verbatim', async () => {
    const m = mock(t());
    await m.p.connect();
    m.p.requestControllerTransmission(
      '[CONTROLLER TASK] reason=x; say: "November one two three four five, radar contact lost."',
      CTX,
    );
    expect(m.out.at(-1)!.text).toBe('November one two three four five, radar contact lost.');
  });
});
