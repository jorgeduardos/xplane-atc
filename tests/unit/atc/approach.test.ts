import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { frequencyOwner, ownerForKhz } from '../../../src/core/ai/context';
import { AtcEngine } from '../../../src/core/atc/AtcEngine';
import { spokenApproach, wordsMatchApproach } from '../../../src/core/atc/approach';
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

// Synthetic navdata (fixtures/navdata-synthetic, invented values): ZZAA has
// an RNAV 09 approach "R09": transition ZZIAF (-30.2,-20.2) → ZZINT (at or
// above 3000), final ZZINT → ZZFAF (-30,-20.11, at or above 1600) → RW09,
// missed: climb, then hold at ZZHLD (3000). Frequencies: GND 121.000,
// TWR 118.000 (SYNTH TWR), APP 125.000 (SYNTH APP, tracon).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-appr-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const ZZIAF = { lat: -30.2, lon: -20.2 };
const PLAN3: FlightPlan = {
  ...PLAN,
  destination: 'ZZAA',
  departureRunway: '27',
  arrivalRunway: null,
  approach: { ident: 'R09', transition: 'ZZIAF' },
  waypoints: [
    PLAN.waypoints[0]!,
    {
      ident: 'ZZIAF',
      kind: 'fix',
      region: 'ZZ',
      navaidType: null,
      ...ZZIAF,
      via: 'DCT',
      altFt: null,
    },
    { ...PLAN.waypoints[0]!, via: 'ADES' },
  ],
};

interface W {
  now: number;
  t: NormalizedTelemetry;
  phase: FlightPhase | null;
  plan: FlightPlan;
}
let w: W;

function tel(o: {
  lat?: number;
  lon?: number;
  alt?: number;
  ground?: boolean;
  com1: number;
}): NormalizedTelemetry {
  const f = frame({
    seq: 1,
    mono: 0,
    pos: { lat: o.lat ?? -30, lon: o.lon ?? -20 },
    alt: o.alt ?? 100,
    agl: (o.alt ?? 100) - 100,
    vs: 0,
    hdg: 90,
    gs: o.ground === false ? 100 : 0,
    onGround: o.ground ?? true,
    paused: false,
    stale: false,
    com1: o.com1,
    code: '4444',
    mode: 'alt',
  });
  return { ...f, motion: { ...f.motion, magVarDeg: 0 } };
}

const asIssued = (o: ReturnType<typeof ownerForKhz>): IssuedBy | null =>
  o ? { facilityKey: o.facilityKey, name: o.name, role: o.role, airport: o.airport } : null;

function world(): AtcWorld {
  return {
    nowMs: () => w.now,
    telemetry: () => w.t,
    flight: () => ({
      phase: w.phase,
      snapshot: { runway: null, nextWaypoint: null, trackTrueDeg: 90 } as never,
    }),
    plan: () => w.plan,
    nav: () => repo,
    owner: () => asIssued(frequencyOwner(repo, w.t).owner),
    ownerOf: (khz, near) => asIssued(ownerForKhz(repo, khz, near)),
  };
}

const CS = 'Tango Echo Sierra Tango one';
const APP = 125000;
const TWR = 118000;

/** IFR clearance read back on the ground, then airborne on approach 8 nm from ZZIAF. */
function inbound(): AtcEngine {
  const e = new AtcEngine(world(), () => 0.5);
  w.t = tel({ com1: 121000 });
  const r = e.issueIfrClearance();
  if (!r.ok) throw new Error(r.reasons.join());
  e.recordReadback(
    { altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000, fix: null, runway: null },
    null,
  );
  w.phase = 'arrival';
  w.t = tel({ com1: APP, lat: -30.25, lon: -20.35, alt: 3000, ground: false });
  e.notePilotTransmission(); // checked in with approach
  return e;
}

beforeEach(() => {
  w = { now: 1_000_000, t: tel({ com1: 121000 }), phase: 'preflight', plan: PLAN3 };
});

describe('approach names', () => {
  it('spoken forms (7110.65 4-8-1 style)', () => {
    expect(spokenApproach('RNAV (GPS) RWY 14')).toBe('RNAV runway one four');
    expect(spokenApproach('RNAV (GPS) Z RWY 14')).toBe('RNAV zulu runway one four');
    expect(spokenApproach('ILS RWY 35')).toBe('ILS runway three five');
    expect(spokenApproach('LOC BC RWY 35')).toBe('localizer back course runway three five');
    expect(spokenApproach('VOR/DME RWY 10')).toBe('VOR DME runway one zero');
    expect(spokenApproach('VOR-A')).toBe('VOR alfa');
  });

  it('matches what a pilot says', () => {
    const r14 = 'RNAV (GPS) RWY 14';
    expect(wordsMatchApproach('RNAV 14', r14)).toBe(true);
    expect(wordsMatchApproach('rnav runway one four', r14)).toBe(true);
    expect(wordsMatchApproach('GPS 14', r14)).toBe(true);
    expect(wordsMatchApproach('ILS 14', r14)).toBe(false);
    expect(wordsMatchApproach('RNAV 32', r14)).toBe(false);
    expect(wordsMatchApproach('RNAV zulu 14', 'RNAV (GPS) Y RWY 14')).toBe(false);
    expect(wordsMatchApproach('ILS 35 left', 'ILS RWY 35L')).toBe(true);
    expect(wordsMatchApproach('VOR alfa', 'VOR-A')).toBe(true);
  });
});

describe('approach clearance', () => {
  it('maintain assigned altitude until the starting fix on the route', () => {
    const e = inbound();
    const r = e.clearApproach(null);
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, maintain three thousand until ZZIAF, cleared RNAV runway niner approach.`,
    );
    expect(e.active().approach).toEqual({ name: 'RNAV (GPS) RWY 09', fix: 'ZZIAF' });
    expect(e.stateTag()).toMatch(/cleared RNAV \(GPS\) RWY 09 approach/);
  });

  it('accepts the pilot words', () => {
    expect(inbound().clearApproach('rnav runway niner').ok).toBe(true);
  });

  it('rejects an approach that is not published, listing the published ones', () => {
    const r = inbound().clearApproach('ILS 9');
    expect(!r.ok && r.reasons.join()).toMatch(/no single approach.*R09 \(RNAV \(GPS\) RWY 09\)/);
  });

  it('only from a radar facility', () => {
    const e = inbound();
    w.t = tel({ com1: TWR, lat: -30.25, lon: -20.35, alt: 3000, ground: false });
    const r = e.clearApproach(null);
    expect(!r.ok && r.reasons.join()).toMatch(/radar/);
  });

  it('never joins the approach off the route without MVA charts', () => {
    w.plan = { ...PLAN3, waypoints: [PLAN3.waypoints[0]!, PLAN3.waypoints[2]!] };
    const r = inbound().clearApproach(null);
    expect(!r.ok && r.reasons.join()).toMatch(/none imported/);
  });

  it('readback: altitude and approach; wrong runway is corrected', () => {
    const e = inbound();
    e.clearApproach(null);
    const bad = e.recordReadback(
      {
        altitudeFt: 3000,
        squawk: null,
        frequencyKhz: null,
        fix: null,
        runway: null,
        approach: 'RNAV 27',
      },
      null,
    );
    expect(bad?.say).toBe(`${CS}, negative, cleared RNAV runway niner approach.`);
    const ok = e.recordReadback(
      {
        altitudeFt: 3000,
        squawk: null,
        frequencyKhz: null,
        fix: 'ZZIAF',
        runway: null,
        approach: 'RNAV 9',
      },
      null,
    );
    expect(ok?.result.kind).toBe('correct');
    expect(ok?.say).toBeNull();
  });

  it('is issued proactively near the starting fix after check-in, once', () => {
    const e = inbound();
    const tasks = e.tick();
    const t = tasks.find((x) => x.reason === 'approach.clearance');
    expect(t?.say).toBe(
      `${CS}, maintain three thousand until ZZIAF, cleared RNAV runway niner approach.`,
    );
    w.now += 1000;
    expect(e.tick().some((x) => x.reason === 'approach.clearance')).toBe(false);
  });

  it('altitude monitoring stops once the starting fix is passed', () => {
    const e = inbound();
    e.clearApproach(null);
    expect(e.active().onProcedure).toBe(false);
    w.t = tel({ com1: APP, ...ZZIAF, alt: 3000, ground: false });
    e.tick();
    expect(e.active().onProcedure).toBe(true);
    // descending on the procedure: no "check altitude"
    w.t = tel({ com1: APP, lat: -30.05, lon: -20.2, alt: 2000, ground: false });
    for (let i = 0; i < 20; i++) {
      w.now += 1000;
      expect(e.tick().some((x) => x.reason === 'altitude.deviation')).toBe(false);
    }
  });
});

describe('tower, landing and missed approach', () => {
  function onFinal(): AtcEngine {
    const e = inbound();
    e.clearApproach(null);
    e.recordReadback(
      {
        altitudeFt: 3000,
        squawk: null,
        frequencyKhz: null,
        fix: null,
        runway: null,
        approach: 'RNAV 9',
      },
      null,
    );
    w.phase = 'final_approach';
    w.t = tel({ com1: APP, lat: -30, lon: -20.14, alt: 1700, ground: false }); // ~1.6 nm before ZZFAF
    return e;
  }

  it('approach hands off to the destination tower near the FAF', () => {
    const e = onFinal();
    const h = e.tick().find((x) => x.reason === 'handoff.tower');
    expect(h?.say).toBe(`${CS}, contact Synth Tower one one eight point zero.`);
    w.now += 1000;
    expect(e.tick().some((x) => x.reason === 'handoff.tower')).toBe(false);
  });

  it('tower check-in: landing clearance for the approach runway', () => {
    const e = onFinal();
    e.tick();
    w.t = tel({ com1: TWR, lat: -30, lon: -20.08, alt: 1200, ground: false });
    expect(e.stateTag()).toMatch(/call clear_to_land/);
    e.notePilotTransmission();
    const r = e.clearLanding();
    expect(r.ok && r.clearance.say).toBe(`${CS}, runway niner, cleared to land.`);
    // answered: no more check-in script on later calls (e.g. the ground handoff readback)
    expect(e.stateTag()).not.toMatch(/call clear_to_land/);
  });

  it('missed approach reported to the tower: back to approach, hold published', () => {
    const e = onFinal();
    e.tick();
    w.t = tel({ com1: TWR, lat: -30, lon: -20.02, alt: 400, ground: false });
    e.notePilotTransmission();
    e.clearLanding();
    w.phase = 'missed_approach';
    const r = e.missedApproach();
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, roger, fly the published missed approach, contact Synth Approach one two five point zero.`,
    );
    expect(r.ok && r.clearance.notes.join()).toMatch(/holds at ZZHLD, 3000 ft/);
    expect(e.active().approach).toBeNull();
    expect(e.active().runway).toBeNull(); // landing clearance cancelled
    expect(e.active().onProcedure).toBe(true);
    expect(e.stateTag()).toMatch(/hold at ZZHLD/);
    // ZZHLD is not where any ZZAA approach starts: a new approach needs vectors.
    w.t = tel({ com1: APP, lat: -30, lon: -19.95, alt: 2500, ground: false });
    e.notePilotTransmission();
    const again = e.clearApproach(null);
    expect(!again.ok && again.reasons.join()).toMatch(/missed-approach hold ZZHLD.*none imported/);
  });

  it('missed approach detected by the flight-state engine is announced once', () => {
    const e = onFinal();
    e.tick();
    w.t = tel({ com1: TWR, lat: -30, lon: -20.0, alt: 500, ground: false });
    e.notePilotTransmission();
    w.phase = 'missed_approach';
    w.now += 1000;
    const m = e.tick().filter((x) => x.reason === 'missed_approach');
    expect(m).toHaveLength(1);
    w.now += 1000;
    expect(e.tick().some((x) => x.reason === 'missed_approach')).toBe(false);
  });
});
