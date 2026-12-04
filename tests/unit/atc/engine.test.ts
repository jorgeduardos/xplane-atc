import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockAiProvider } from '../../../src/core/ai/MockAiProvider';
import { ATC_TOOLS } from '../../../src/core/ai/tools/atc';
import { READ_TOOLS } from '../../../src/core/ai/tools/read';
import { ToolRouter } from '../../../src/core/ai/tools/router';
import type { ToolContext } from '../../../src/core/ai/tools/types';
import { AtcEngine } from '../../../src/core/atc/AtcEngine';
import { spokenAirportName, spokenSquawk } from '../../../src/core/atc/phraseology';
import { allocateSquawk, isAssignableSquawk } from '../../../src/core/atc/squawk';
import type { AtcWorld, IssuedBy } from '../../../src/core/atc/types';
import type { FlightPhase } from '../../../src/core/events/types';
import type { FlightPlan } from '../../../src/core/flightplan/types';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

// Synthetic navdata (fixtures/navdata-synthetic, invented ZZ* world):
// ZZAA "Synthetic Field One" APP 125.000 (no DEP row), SYNTH APP TRACON 0-12000 ft.
// ZZBB "Synthetic Legacy Field". Route ZZAA DCT QQMID ZZBB, cruise 3000.
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-atc-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const GND: IssuedBy = { facilityKey: 'ZZAA:ground', name: 'SYN GND' };
const APP: IssuedBy = { facilityKey: 'ZZA tracon SYNTH APP', name: 'SYNTH APP' };

interface W {
  now: number;
  t: NormalizedTelemetry | null;
  phase: FlightPhase | null;
  next: string | null;
  plan: FlightPlan | null;
  owner: IssuedBy | null;
}
let w: W;

function tel(
  o: {
    lat?: number;
    lon?: number;
    alt?: number;
    ground?: boolean;
    code?: string;
    stale?: boolean;
  } = {},
) {
  return frame({
    seq: 1,
    mono: 1000,
    pos: { lat: o.lat ?? -30, lon: o.lon ?? -20 },
    alt: o.alt ?? 100,
    agl: (o.alt ?? 100) - 100,
    vs: 0,
    hdg: 270,
    gs: o.ground === false ? 100 : 0,
    onGround: o.ground ?? true,
    paused: false,
    stale: o.stale ?? false,
    com1: 121000,
    code: o.code ?? '4444',
    mode: 'alt',
  });
}

function world(): AtcWorld {
  return {
    nowMs: () => w.now,
    telemetry: () => w.t,
    flight: () => ({
      phase: w.phase,
      snapshot: w.next === null ? null : ({ nextWaypoint: w.next } as never),
    }),
    plan: () => w.plan,
    nav: () => repo,
    owner: () => w.owner,
    ownerOf: () => null,
  };
}

/** random() = 0.5 → squawk "4444" (first digit 1 + 3, then 4s). */
const engine = (): AtcEngine => new AtcEngine(world(), () => 0.5);

const airborne = (alt = 3000, code = '4444'): void => {
  w.t = tel({ lon: -20.3, alt, ground: false, code });
  w.phase = 'cruise';
  w.next = 'QQMID';
  w.owner = APP;
};

beforeEach(() => {
  w = { now: 1_000_000, t: tel(), phase: 'preflight', next: null, plan: PLAN, owner: GND };
});

const CLEARANCE =
  'Tango Echo Sierra Tango one, cleared to Synthetic Legacy Field airport as filed, climb and maintain three thousand, departure frequency one two five point zero, squawk four four four four.';

describe('IFR clearance', () => {
  it('builds CRAFT from the plan and navdata', () => {
    const r = engine().issueIfrClearance();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.clearance.say).toBe(CLEARANCE);
    expect(r.clearance.required).toEqual(['altitude', 'squawk', 'departure']);
    expect(r.clearance.issuedBy).toEqual(GND);
  });

  it('caps the initial altitude at the TRACON ceiling and adds an expect', () => {
    w.plan = { ...PLAN, cruiseAltFt: 15000 };
    const r = engine().issueIfrClearance();
    expect(r.ok && r.clearance.say).toContain(
      'climb and maintain one two thousand, expect one five thousand one zero minutes after departure',
    );
  });

  it('re-issues the same clearance (same squawk) on request', () => {
    const e = new AtcEngine(
      world(),
      (() => {
        let i = 0;
        return () => [0.5, 0.1, 0.2, 0.3, 0.9, 0.9, 0.9, 0.9][i++ % 8]!;
      })(),
    );
    const a = e.issueIfrClearance();
    const b = e.issueIfrClearance();
    expect(a.ok && b.ok && b.reissued).toBe(true);
    expect(a.ok && b.ok && a.clearance.say === b.clearance.say).toBe(true);
  });

  it.each([
    ['airborne', () => airborne()],
    ['VFR plan', () => (w.plan = { ...PLAN, flightRules: 'VFR' })],
    ['no plan', () => (w.plan = null)],
    ['no facility on frequency', () => (w.owner = null)],
    ['stale telemetry', () => (w.t = tel({ stale: true }))],
    ['away from the departure airport', () => (w.t = tel({ lon: -20.5 }))],
  ])('rejects: %s', (_n, setup) => {
    setup();
    const r = engine().issueIfrClearance();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons.length).toBeGreaterThan(0);
  });
});

describe('readback', () => {
  const heard = (o: Partial<{ altitudeFt: number; squawk: string; frequencyKhz: number }>) => ({
    altitudeFt: o.altitudeFt ?? null,
    squawk: o.squawk ?? null,
    frequencyKhz: o.frequencyKhz ?? null,
    fix: null,
    runway: null,
  });

  it('correct readback → "readback correct"', () => {
    const e = engine();
    e.issueIfrClearance();
    const r = e.recordReadback(
      heard({ altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000 }),
      'x',
    );
    expect(r?.result.kind).toBe('correct');
    expect(r?.say).toBe('Tango Echo Sierra Tango one, readback correct.');
    expect(e.all()[0]!.status).toBe('read_back_ok');
  });

  it('wrong squawk → negative with the correct code', () => {
    const e = engine();
    e.issueIfrClearance();
    const r = e.recordReadback(
      heard({ altitudeFt: 3000, squawk: '4434', frequencyKhz: 125000 }),
      null,
    );
    expect(r?.say).toBe('Tango Echo Sierra Tango one, negative, squawk four four four four.');
    expect(e.all()[0]!.status).toBe('read_back_incorrect');
    // a corrected readback then succeeds
    const r2 = e.recordReadback(
      heard({ altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000 }),
      null,
    );
    expect(r2?.result.kind).toBe('correct');
  });

  it('missing frequency → repeats it without "negative"', () => {
    const e = engine();
    e.issueIfrClearance();
    const r = e.recordReadback(heard({ altitudeFt: 3000, squawk: '4444' }), null);
    expect(r?.say).toBe(
      'Tango Echo Sierra Tango one, departure frequency one two five point zero.',
    );
  });

  it('frequency within half a channel matches (125.0 for 125.000)', () => {
    const e = engine();
    e.issueIfrClearance();
    expect(
      e.recordReadback(heard({ altitudeFt: 3000, squawk: '4444', frequencyKhz: 125002 }), null)
        ?.result.kind,
    ).toBe('correct');
  });

  it('nothing pending → null', () => {
    expect(engine().recordReadback(heard({ altitudeFt: 3000 }), null)).toBeNull();
  });
});

describe('altitude and direct-to', () => {
  it('assigns a climb, supersedes the previous altitude, refuses below the filed cruise', () => {
    const e = engine();
    e.issueIfrClearance();
    airborne(3000);
    const r = e.assignAltitude(5000);
    expect(r.ok && r.clearance.say).toBe(
      'Tango Echo Sierra Tango one, climb and maintain five thousand.',
    );
    expect(e.active().altitudeFt).toBe(5000);
    expect(e.assignAltitude(5000).ok).toBe(false); // redundant
    const low = e.assignAltitude(2000);
    expect(low.ok).toBe(false);
    if (!low.ok) expect(low.reasons.join()).toMatch(/imported MVA/);
    expect(e.assignAltitude(4000).ok).toBe(true);
    expect(
      e
        .all()
        .filter((c) => c.kind === 'altitude')
        .map((c) => c.status),
    ).toEqual(['superseded', 'transmitted']);
    expect(e.assignAltitude(18000).ok).toBe(false);
    expect(e.assignAltitude(4550).ok).toBe(false);
  });

  it('refuses an altitude before any IFR clearance', () => {
    airborne();
    expect(engine().assignAltitude(5000).ok).toBe(false);
  });

  it('clears direct only to a fix ahead on the route, airborne', () => {
    const e = engine();
    e.issueIfrClearance();
    expect(e.clearDirect('QQMID').ok).toBe(false); // on the ground
    airborne();
    const r = e.clearDirect('qqmid');
    expect(r.ok && r.clearance.say).toBe('Tango Echo Sierra Tango one, cleared direct QQMID.');
    expect(e.active().directTo).toBe('QQMID');
    expect(e.clearDirect('QQIAF').ok).toBe(false); // not on the route
    w.next = 'ZZBB'; // QQMID passed
    expect(e.active().directTo).toBeNull();
    expect(e.clearDirect('QQMID').ok).toBe(false); // behind
  });
});

describe('compliance monitoring', () => {
  function run(e: AtcEngine, ms: number, step = 1000) {
    const out = [];
    for (let t = 0; t < ms; t += step) {
      w.now += step;
      out.push(...e.tick());
    }
    return out;
  }

  it('calls an altitude deviation only after the altitude was reached, then cools down', () => {
    const e = engine();
    e.issueIfrClearance();
    airborne(2000); // climbing: not reached yet
    e.notePilotTransmission(); // checked in with approach
    expect(run(e, 10_000)).toEqual([]);
    airborne(3050);
    expect(run(e, 6000)).toEqual([]); // reached (within 100 ft for 5 s)
    airborne(3350); // 350 ft off
    const t = run(e, 6000);
    expect(t.map((x) => x.say)).toEqual([
      'Tango Echo Sierra Tango one, check altitude, maintain three thousand.',
    ]);
    expect(t[0]!.facilityKey).toBe(APP.facilityKey);
    expect(run(e, 30_000)).toEqual([]); // cooldown
  });

  it('does not call deviations with stale telemetry', () => {
    const e = engine();
    e.issueIfrClearance();
    airborne(3000);
    run(e, 6000);
    w.t = {
      ...tel({ lon: -20.3, alt: 3500, ground: false }),
      quality: { ...tel().quality, stale: true },
    };
    expect(run(e, 20_000).filter((x) => x.reason === 'altitude.deviation')).toEqual([]);
  });

  it('calls a squawk mismatch after the grace period, airborne only', () => {
    const e = engine();
    e.issueIfrClearance();
    e.notePilotTransmission();
    w.t = tel({ code: '1200' });
    expect(run(e, 60_000)).toEqual([]); // on the ground
    airborne(3000, '1200');
    const t = run(e, 11_000).filter((x) => x.reason === 'xpdr.code.mismatch');
    expect(t.map((x) => x.say)).toEqual([
      'Tango Echo Sierra Tango one, reset transponder, squawk four four four four.',
    ]);
  });

  it('prompts once when the pilot never answers a clearance', () => {
    const e = engine();
    e.issueIfrClearance();
    const t = run(e, 40_000).filter((x) => x.reason === 'readback_prompt');
    expect(t.map((x) => x.say)).toEqual(['Tango Echo Sierra Tango one, how do you read?']);
    expect(t[0]!.facilityKey).toBe(GND.facilityKey);
  });

  it('the 20 s readback window starts when ATC stops speaking', () => {
    const e = engine();
    e.issueIfrClearance();
    e.noteAtcSpeech(true); // clearance being spoken for 15 s
    expect(run(e, 15_000).filter((x) => x.reason === 'readback_prompt')).toEqual([]);
    e.noteAtcSpeech(false);
    // 25 s after issue but only 10 s after the speech ended: no prompt yet
    expect(run(e, 10_000).filter((x) => x.reason === 'readback_prompt')).toEqual([]);
    expect(run(e, 11_000).filter((x) => x.reason === 'readback_prompt')).toHaveLength(1);
  });

  it('no prompt when the pilot transmitted after the clearance', () => {
    const e = engine();
    e.issueIfrClearance();
    w.now += 5000;
    e.notePilotTransmission();
    expect(run(e, 40_000).filter((x) => x.reason === 'readback_prompt')).toEqual([]);
  });
});

describe('state tag and tools', () => {
  it('summarizes assignments for the model', () => {
    const e = engine();
    expect(e.stateTag()).toBe('[ATC STATE] No IFR clearance issued yet.');
    e.issueIfrClearance();
    expect(e.stateTag()).toBe(
      '[ATC STATE] IFR clearance to ZZBB (transmitted) · assigned altitude 3000 ft · squawk 4444 · departure 125.000',
    );
  });

  function router(e: AtcEngine | null, classes: ('read' | 'mutation')[] = ['read', 'mutation']) {
    const ctx: ToolContext = {
      nowMs: () => w.now,
      telemetry: () => w.t,
      flight: () => ({ phase: w.phase, snapshot: null }),
      plan: () => w.plan,
      nav: () => repo,
      atc: () => e,
    };
    return new ToolRouter(ATC_TOOLS, ctx, new Set(classes));
  }
  const call = (r: ToolRouter, name: string, args: unknown = {}) =>
    JSON.parse(r.execute(name, JSON.stringify(args)));

  it('mutation tools are hidden and refused when only read tools are allowed', () => {
    const r = router(engine(), ['read']);
    expect(r.definitions().map((d) => d.name)).toEqual(['get_active_clearances']);
    expect(call(r, 'issue_ifr_clearance').error.code).toBe('unknown_tool');
  });

  it('issue → readback through the router', () => {
    const e = engine();
    const r = router(e);
    const issued = call(r, 'issue_ifr_clearance');
    expect(issued.ok).toBe(true);
    expect(issued.data.say).toBe(CLEARANCE);
    const rb = call(r, 'record_pilot_readback', {
      altitude_ft: 3000,
      squawk: '4444',
      frequency_mhz: 125.0,
      fix: null,
      transcript: 'maintain 3000, 125.0, squawk 4444',
    });
    expect(rb.data).toMatchObject({
      result: 'correct',
      say: 'Tango Echo Sierra Tango one, readback correct.',
    });
    expect(call(r, 'get_active_clearances').data.active).toMatchObject({
      squawk: '4444',
      altitudeFt: 3000,
    });
  });

  it('rejections tell the model to say unable; bad args never reach the engine', () => {
    const r = router(engine());
    const rej = call(r, 'assign_altitude', { altitude_ft: 5000 });
    expect(rej.ok).toBe(false);
    expect(rej.error.code).toBe('rejected');
    expect(rej.data.reply).toMatch(/unable/);
    expect(call(r, 'record_pilot_readback', { squawk: '12345' }).error.code).toBe(
      'invalid_arguments',
    );
    expect(call(r, 'clear_direct', { fix: 'QQ MID; drop' }).error.code).toBe('invalid_arguments');
  });

  it('no engine → atc_unavailable', () => {
    expect(call(router(null), 'issue_ifr_clearance').error.code).toBe('atc_unavailable');
  });
});

describe('spoken forms and squawk codes', () => {
  it('airport names and squawks', () => {
    expect(spokenAirportName('Scholes Intl At Galveston')).toBe(
      'Scholes International At Galveston',
    );
    expect(spokenAirportName('LONE STAR EXEC AIRPORT')).toBe('Lone Star Executive');
    expect(spokenSquawk('4521')).toBe('four five two one');
  });

  it('never allocates reserved or non-discrete codes', () => {
    let seed = 1;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 2000; i++) {
      const c = allocateSquawk(rnd);
      expect(isAssignableSquawk(c)).toBe(true);
      expect(['7500', '7600', '7700', '1200'].includes(c)).toBe(false);
      expect(c.endsWith('00')).toBe(false);
    }
    expect(isAssignableSquawk('7700')).toBe(false);
    expect(isAssignableSquawk('1280')).toBe(false); // 8 is not octal
  });
});

describe('offline mock clearance flow', () => {
  it('request → clearance → wrong readback → correction → correct readback', async () => {
    const e = engine();
    const ctx: ToolContext = {
      nowMs: () => w.now,
      telemetry: () => w.t,
      flight: () => ({ phase: w.phase, snapshot: null }),
      plan: () => w.plan,
      nav: () => repo,
      atc: () => e,
    };
    const router = new ToolRouter(
      [...READ_TOOLS, ...ATC_TOOLS],
      ctx,
      new Set(['read', 'mutation']),
    );
    let id = 0;
    const p = new MockAiProvider(
      router,
      () => w.now,
      () => `m${++id}`,
    );
    const atc: string[] = [];
    p.transcript.on((x) => x.role === 'atc' && atc.push(x.text));
    await p.connect();
    const C = { items: [], facility: 'SYN GND', respond: true };
    p.sendPilotText('Ground, TEST1, IFR to ZZBB, ready to copy', C);
    p.sendPilotText('maintain 3000, 125.0, squawk 4434, TEST1', C);
    p.sendPilotText('maintain 3000, 125.0, squawk 4444, TEST1', C);
    expect(atc).toEqual([
      CLEARANCE,
      'Tango Echo Sierra Tango one, negative, squawk four four four four.',
      'Tango Echo Sierra Tango one, readback correct.',
    ]);
  });
});
