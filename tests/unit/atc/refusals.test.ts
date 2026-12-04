import { describe, expect, it } from 'vitest';
import { AtcEngine } from '../../../src/core/atc/AtcEngine';
import type { AtcWorld } from '../../../src/core/atc/types';
import { ATC_TOOLS } from '../../../src/core/ai/tools/atc';
import { ToolRouter } from '../../../src/core/ai/tools/router';
import type { FlightPlan } from '../../../src/core/flightplan/types';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

// Refusals the pilot can act on carry engine-rendered words (no silent "stand by").

function tel(tail: string | null): NormalizedTelemetry {
  const f = frame({
    seq: 1,
    mono: 0,
    pos: { lat: -30, lon: -20 },
    alt: 100,
    agl: 0,
    vs: 0,
    hdg: 90,
    gs: 0,
    onGround: true,
    paused: false,
    stale: false,
    com1: 121000,
    code: '1200',
    mode: 'alt',
  });
  return { ...f, aircraft: { ...f.aircraft, tailNumber: tail } };
}

const world = (plan: FlightPlan | null, tail: string | null): AtcWorld => ({
  nowMs: () => 1_000_000,
  telemetry: () => tel(tail),
  flight: () => ({ phase: 'preflight', snapshot: null }),
  plan: () => plan,
  nav: () => null,
  owner: () => ({ facilityKey: 'k', name: 'SYNTH GND', role: 'ground', airport: 'ZZAA' }),
  ownerOf: () => null,
});

describe('IFR clearance refusals', () => {
  it('no flight plan: tells the pilot, using the sim tail number', () => {
    const r = new AtcEngine(world(null, 'N31634')).issueIfrClearance();
    expect(!r.ok && r.say).toBe(
      'November three one six three four, no flight plan on file for you. File your flight plan and call me back.',
    );
  });

  it('no flight plan and no usable tail number: "Aircraft calling"', () => {
    const r = new AtcEngine(world(null, 'AeroSphere Warrior')).issueIfrClearance();
    expect(!r.ok && r.say).toMatch(/^Aircraft calling, no flight plan on file/);
  });

  it('VFR plan on file', () => {
    const r = new AtcEngine(world({ ...PLAN, flightRules: 'VFR' }, null)).issueIfrClearance();
    expect(!r.ok && r.say).toMatch(/your flight plan on file is VFR, unable IFR clearance\.$/);
  });

  it('the tool returns the words to speak, logs the call, and notes the refusal', () => {
    const e = new AtcEngine(world(null, 'N31634'));
    const lines: string[] = [];
    const router = new ToolRouter(
      ATC_TOOLS,
      { nowMs: () => 1_000_000, atc: () => e } as never,
      new Set(['read', 'mutation']),
      (l) => lines.push(l),
    );
    const out = JSON.parse(router.execute('issue_ifr_clearance', '{}'));
    expect(out.ok).toBe(false);
    expect(out.data.say).toMatch(/no flight plan on file/);
    expect(lines[0]).toMatch(
      /^tool issue_ifr_clearance\(\{\}\) → rejected: no flight plan is filed.* say: "November/,
    );
    expect(e.view().notes.at(-1)).toMatch(/^IFR clearance refused: no flight plan is filed/);
  });

  it('a correct readback of a non-IFR clearance ends the turn silently', () => {
    const e = new AtcEngine(world(null, 'N31634'));
    const router = new ToolRouter(
      ATC_TOOLS,
      { nowMs: () => 1_000_000, atc: () => e } as never,
      new Set(['read', 'mutation']),
    );
    // Nothing pending: no end_turn (the model answers normally)
    const none = JSON.parse(router.execute('record_pilot_readback', '{"altitude_ft":3000}'));
    expect(none.end_turn).toBeUndefined();
    expect(none.data.result).toBe('nothing_pending');
  });
});
