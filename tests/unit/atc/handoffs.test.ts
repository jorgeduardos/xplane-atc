import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { frequencyOwner, ownerForKhz } from '../../../src/core/ai/context';
import { AtcEngine } from '../../../src/core/atc/AtcEngine';
import { facilityFrequencyNear } from '../../../src/core/atc/handoffs';
import { spokenFacility, spokenRunway, spokenWind } from '../../../src/core/atc/phraseology';
import type { AtcWorld, IssuedBy } from '../../../src/core/atc/types';
import type { FlightPhase } from '../../../src/core/events/types';
import type { FlightPlan } from '../../../src/core/flightplan/types';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { parseMetarFile, type Metar } from '../../../src/core/weather/metar';
import { facilityLabel } from '../../../src/core/atc/phraseology';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

// Synthetic navdata (fixtures/navdata-synthetic, invented values):
// ZZAA runway 09/27; apt.dat GND 121.000 "SYN GND", TWR 118.000, APP 125.000.
// atc.dat: SYNTH TWR (twr, ZZAA, 0-2599 ft around ZZAA), SYNTH APP (tracon,
// 125.000, lon -21..-19), SYNTH (ctr, 133.000, lon -23..-21).
// Flight: ZZAA → ZZAA (departure and return), cruise 3000.
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-handoff-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const PLAN2: FlightPlan = {
  ...PLAN,
  destination: 'ZZAA',
  departureRunway: '27',
  arrivalRunway: '27',
  approach: null,
  waypoints: [PLAN.waypoints[0]!, PLAN.waypoints[1]!, { ...PLAN.waypoints[0]!, via: 'ADES' }],
};

interface W {
  metar: Metar | null;
  now: number;
  t: NormalizedTelemetry;
  phase: FlightPhase | null;
  runway: { airport: string; runway: string; alignedEnd: string | null } | null;
}
let w: W;

function tel(o: {
  lat?: number;
  lon?: number;
  alt?: number;
  agl?: number;
  ground?: boolean;
  com1: number;
  hdg?: number;
  gs?: number;
}): NormalizedTelemetry {
  const f = frame({
    seq: 1,
    mono: 0,
    pos: { lat: o.lat ?? -30, lon: o.lon ?? -20 },
    alt: o.alt ?? 100,
    agl: o.agl ?? (o.alt ?? 100) - 100,
    vs: 0,
    hdg: o.hdg ?? 270,
    gs: o.gs ?? (o.ground === false ? 100 : 0),
    onGround: o.ground ?? true,
    paused: false,
    stale: false,
    com1: o.com1,
    code: '4444',
    mode: 'alt',
  });
  return {
    ...f,
    motion: { ...f.motion, magVarDeg: 0 },
    environment: {
      ...f.environment,
      windDirTrueDeg: 200,
      windKt: 20,
      surfaceWindDirTrueDeg: 260,
      surfaceWindKt: 8,
      qnhInHg: 29.92,
    },
  };
}

const asIssued = (o: ReturnType<typeof ownerForKhz>): IssuedBy | null =>
  o ? { facilityKey: o.facilityKey, name: o.name, role: o.role, airport: o.airport } : null;

function world(): AtcWorld {
  return {
    nowMs: () => w.now,
    telemetry: () => w.t,
    flight: () => ({
      phase: w.phase,
      snapshot: {
        runway: w.runway,
        nextWaypoint: null,
        trackTrueDeg: w.t.motion.trackTrueDeg,
      } as never,
    }),
    plan: () => PLAN2,
    nav: () => repo,
    owner: () => asIssued(frequencyOwner(repo, w.t).owner),
    ownerOf: (khz, near) => asIssued(ownerForKhz(repo, khz, near)),
    metar: (icao) => (w.metar?.icao === icao ? w.metar : null),
  };
}

const CS = 'Tango Echo Sierra Tango one';

/** IFR clearance issued on ground frequency and read back correctly. */
function cleared(): AtcEngine {
  const e = new AtcEngine(world(), () => 0.5);
  w.t = tel({ com1: 121000 });
  const r = e.issueIfrClearance();
  if (!r.ok) throw new Error(r.reasons.join());
  e.recordReadback(
    { altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000, fix: null, runway: null },
    null,
  );
  return e;
}

function run(e: AtcEngine, ms: number) {
  const out = [];
  for (let t = 0; t < ms; t += 1000) {
    w.now += 1000;
    out.push(...e.tick());
  }
  return out;
}

beforeEach(() => {
  w = {
    metar: null,
    now: Date.UTC(2026, 11, 3, 18),
    t: tel({ com1: 121000 }),
    phase: 'lined_up',
    runway: null,
  };
});

describe('takeoff and landing clearances', () => {
  it('tower clears for takeoff on the runway the aircraft is lined up on, with surface wind', () => {
    const e = cleared();
    w.t = tel({ com1: 118000 });
    w.runway = { airport: 'ZZAA', runway: '09/27', alignedEnd: '27' };
    const r = e.clearTakeoff();
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, wind two six zero at eight, runway two seven, cleared for takeoff.`,
    );
    // runway readback
    expect(
      e.recordReadback(
        { altitudeFt: null, squawk: null, frequencyKhz: null, fix: null, runway: '27' },
        null,
      )?.say,
    ).toBeNull();
  });

  it('wrong runway readback is corrected', () => {
    const e = cleared();
    w.t = tel({ com1: 118000 });
    e.clearTakeoff();
    expect(
      e.recordReadback(
        { altitudeFt: null, squawk: null, frequencyKhz: null, fix: null, runway: '09' },
        null,
      )?.say,
    ).toBe(`${CS}, negative, runway two seven.`);
  });

  it('refuses takeoff from ground frequency or before the clearance readback', () => {
    const e = cleared();
    expect(e.clearTakeoff().ok).toBe(false); // still on ground frequency
    const e2 = new AtcEngine(world(), () => 0.5);
    e2.issueIfrClearance(); // not read back
    w.t = tel({ com1: 118000 });
    const r = e2.clearTakeoff();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons.join()).toMatch(/read back/);
  });

  it('clears to land only close in, from the destination tower', () => {
    const e = cleared();
    w.phase = 'arrival';
    w.t = tel({ com1: 118000, lon: -20.4, alt: 3000, ground: false, hdg: 90 });
    expect(e.clearLanding().ok).toBe(false); // ~21 nm out
    w.t = tel({ com1: 125000, lon: -20.15, alt: 1500, ground: false, hdg: 90 });
    expect(e.clearLanding().ok).toBe(false); // approach frequency
    w.t = tel({ com1: 118000, lon: -20.15, alt: 1500, ground: false, hdg: 90 });
    const r = e.clearLanding();
    // sim surface wind (within 15 nm), not the 200°/20 kt wind at the aircraft
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, wind two six zero at eight, runway two seven, cleared to land.`,
    );
  });
});

describe('handoffs', () => {
  it('tower → departure after takeoff, then check-in with radar contact and altimeter', () => {
    const e = cleared();
    w.phase = 'initial_climb';
    w.t = tel({ com1: 118000, alt: 400, agl: 300, ground: false });
    expect(run(e, 20_000)).toEqual([]); // below 400 ft AGL
    w.t = tel({ com1: 118000, alt: 600, agl: 500, ground: false });
    const t = run(e, 12_000);
    expect(t.map((x) => x.say)).toEqual([`${CS}, contact Synth Approach one two five point zero.`]);
    expect(t[0]!.reason).toBe('handoff.departure');
    expect(t[0]!.expectReadback).toBe(true);
    expect(e.active().contact).toEqual({ name: 'Synth Approach', khz: 125000 });
    expect(e.stateTag()).toContain('you handed this aircraft to Synth Approach');
    // pilot switches and checks in
    w.t = tel({ com1: 125000, alt: 800, agl: 700, ground: false });
    expect(e.stateTag()).toContain(
      `on check-in reply exactly: "${CS}, Synth Approach, radar contact, altimeter two niner niner two."`,
    );
    e.notePilotTransmission();
    expect(e.active().contact).toBeNull();
    expect(e.all().find((c) => c.kind === 'frequency')!.status).toBe('complied');
    expect(run(e, 30_000).filter((x) => x.reason === 'handoff.departure')).toEqual([]); // once
  });

  it('readback made after switching still gets the check-in reply on the next call', () => {
    const e = cleared();
    w.phase = 'initial_climb';
    w.t = tel({ com1: 118000, alt: 600, agl: 500, ground: false });
    run(e, 12_000);
    w.t = tel({ com1: 125000, alt: 800, agl: 700, ground: false });
    e.notePilotTransmission(); // "125.0, Tango Echo…" already on the new frequency
    expect(e.active().contact).toBeNull();
    e.notePilotTransmission(); // "Synth Approach, with you"
    expect(e.stateTag()).toContain('on check-in reply exactly');
    e.notePilotTransmission(); // later calls: no more check-in script
    expect(e.stateTag()).not.toContain('on check-in reply exactly');
  });

  it('a radar frequency known only from apt.dat counts as part of the TRACON (no handoff to itself)', () => {
    // Like KCLL's "HOUSTON APP/DEP" 134.30, which atc.dat does not list: the
    // owner is "radar:<khz>", never an atc.dat id. Inside SYNTH APP's area the
    // engine used to hand the pilot to SYNTH APP on the frequency it was on.
    const base = world();
    const e = new AtcEngine(
      {
        ...base,
        owner: () => ({
          facilityKey: 'radar:125000',
          name: 'Synth Approach',
          role: 'approach',
          airport: 'ZZAA',
        }),
        ownerOf: (khz, near) =>
          khz === 125000
            ? {
                facilityKey: 'radar:125000',
                name: 'Synth Approach',
                role: 'approach',
                airport: 'ZZAA',
              }
            : base.ownerOf(khz, near),
      },
      () => 0.5,
    );
    w.t = tel({ com1: 121000 });
    e.issueIfrClearance();
    e.recordReadback(
      { altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000, fix: null, runway: null },
      null,
    );
    w.phase = 'cruise';
    w.t = tel({ com1: 125000, lon: -20.7, alt: 3000, ground: false, hdg: 0 }); // 36 nm out, inside SYNTH APP
    expect(run(e, 5000)).toEqual([]);
    expect(e.stateTag()).not.toContain('you handed this aircraft');
  });

  it('TRACON → center at the polygon boundary ahead', () => {
    const e = cleared();
    w.phase = 'cruise';
    w.t = tel({ com1: 125000, lon: -20.9, alt: 3000, ground: false, hdg: 270 });
    const t = run(e, 2000);
    expect(t.map((x) => x.say)).toEqual([
      `${CS}, contact Synth Center one three three point zero.`,
    ]);
    expect(t[0]!.reason).toBe('handoff.boundary');
  });

  it('center → destination approach frequency inside 30 nm', () => {
    const e = cleared();
    w.phase = 'arrival';
    w.t = tel({ com1: 133000, lon: -20.4, alt: 3000, ground: false, hdg: 90 });
    const t = run(e, 2000);
    expect(t.map((x) => x.say)).toEqual([`${CS}, contact Synth Approach one two five point zero.`]);
    expect(t[0]!.reason).toBe('handoff.arrival');
  });

  it('tower → ground after landing', () => {
    const e = cleared();
    w.phase = 'arrival';
    w.t = tel({ com1: 118000, lon: -20.15, alt: 1500, ground: false, hdg: 90 });
    e.clearLanding();
    w.phase = 'landing_rollout';
    w.t = tel({ com1: 118000, lon: -20.01, gs: 20 });
    const t = run(e, 2000);
    expect(t.map((x) => x.say)).toEqual([`${CS}, contact Syn Ground one two one point zero.`]);
  });

  it('never invents a frequency: multi-frequency facility with nothing published nearby', () => {
    const tower = repo
      .facilitiesAt({ lat: -30, lon: -20 }, 500)
      .find((h) => h.facility.role === 'twr')!.facility;
    expect(tower.frequenciesKhz.length).toBeGreaterThan(1);
    expect(facilityFrequencyNear(repo, tower, { lat: -30, lon: -20 })).toBeNull();
    const ctr = repo
      .facilitiesAt({ lat: -30, lon: -22 }, 3000)
      .find((h) => h.facility.role === 'ctr')!.facility;
    expect(facilityFrequencyNear(repo, ctr, { lat: -30, lon: -22 })).toBe(133000);
  });
});

describe('spoken forms', () => {
  it('runways, wind and facility names', () => {
    expect(spokenRunway('17R')).toBe('one seven right');
    expect(spokenRunway('09')).toBe('niner');
    expect(spokenRunway('36C')).toBe('three six center');
    expect(spokenRunway('4L')).toBe('four left');
    expect(spokenWind(163, 8)).toBe('wind one six zero at eight');
    expect(spokenWind(2, 12)).toBe('wind three six zero at one two');
    expect(spokenWind(200, 2)).toBe('wind calm');
    expect(spokenFacility('HOUSTON', 'tracon', 'departure')).toBe('Houston Departure');
    expect(spokenFacility('HOUSTON', 'tracon')).toBe('Houston Approach');
    expect(spokenFacility('HOUSTON', 'ctr')).toBe('Houston Center');
    expect(spokenFacility('HOOKS', 'twr')).toBe('Hooks Tower');
    expect(spokenFacility('HOOKS GND', 'ground')).toBe('Hooks Ground');
    expect(spokenFacility('HOUSTON APPROACH', 'approach')).toBe('Houston Approach');
    expect(spokenFacility('HOUSTON APP/DEP', 'approach', 'departure')).toBe('Houston Departure');
  });
});

describe('airport weather (D-022)', () => {
  // Invented report for the invented airport ZZAA.
  const file = (alt: string, hhmm = '17:55') =>
    `2026/12/03 ${hhmm}\nZZAA 031755Z 13012G20KT 10SM CLR 21/16 ${alt} RMK AO2 A9999\n\n2026/12/03 17:00\nZZAB 031700Z VRB04KT 9999 Q1013\n`;

  it('parses wind, gusts, variable wind, A and Q altimeters, ignores remarks', () => {
    const m = parseMetarFile(file('A2992'));
    expect(m.get('ZZAA')).toMatchObject({
      windDirTrueDeg: 130,
      windKt: 12,
      gustKt: 20,
      altimeterInHg: 29.92,
    });
    expect(m.get('ZZAA')!.observedAtMs).toBe(Date.UTC(2026, 11, 3, 17, 55));
    expect(m.get('ZZAB')).toMatchObject({ windDirTrueDeg: null, windKt: 4, altimeterInHg: 29.91 });
    expect(parseMetarFile('garbage\n2026/12/03 17:00\nnot a metar\n').size).toBe(0);
  });

  it('uses a recent METAR whose altimeter agrees with the sim', () => {
    const e = cleared();
    w.metar = parseMetarFile(file('A2992')).get('ZZAA')!;
    w.t = tel({ com1: 118000 });
    const r = e.clearTakeoff();
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, wind one three zero at one two gusts two zero, runway two seven, cleared for takeoff.`,
    );
    expect(e.airportWeather('ZZAA')).toMatchObject({ source: 'metar', altimeterInHg: 29.92 });
  });

  it('ignores a METAR the sim is not flying (altimeter disagrees) or an old one', () => {
    const e = cleared();
    w.metar = parseMetarFile(file('A3010')).get('ZZAA')!;
    expect(e.airportWeather('ZZAA').source).toBe('sim');
    expect(e.notes.join()).toMatch(/altimeter disagrees/);
    w.metar = parseMetarFile(file('A2992', '12:00')).get('ZZAA')!;
    expect(e.airportWeather('ZZAA').source).toBe('sim');
  });

  it('no wind far from the airport without a METAR', () => {
    const e = cleared();
    w.t = tel({ com1: 125000, lon: -20.6, alt: 3000, ground: false });
    expect(e.airportWeather('ZZAA')).toMatchObject({ wind: null, source: null });
  });
});

describe('frequency owners and names (D-022)', () => {
  it('ATIS and UNICOM frequencies have no ATC owner', () => {
    expect(ownerForKhz(repo, 122000, { lat: -30, lon: -20 })).toBeNull(); // ZZAA ATIS
  });

  it('labels without a place get one; spacing cleaned', () => {
    expect(facilityLabel('HOUSTON APP/ DEP', 'X')).toBe('HOUSTON APP/DEP');
    expect(facilityLabel('TWR', 'EASTERWOOD')).toBe('EASTERWOOD TWR');
    expect(facilityLabel('GND/ CLNC DEV', 'EASTERWOOD')).toBe('EASTERWOOD GND/CLNC DEV');
    expect(spokenFacility('EASTERWOOD GND/CLNC DEV', 'ground')).toBe('Easterwood Ground');
    expect(spokenFacility('HOUSTON APP/DEP', 'approach')).toBe('Houston Approach');
    expect(spokenFacility('SYN GND', 'ground')).toBe('Syn Ground');
    expect(spokenFacility('HOUSTON APCH', 'approach')).toBe('Houston Approach');
    expect(spokenFacility('SOCAL APP 01', 'approach')).toBe('Socal Approach');
    expect(spokenFacility('HOUSTON CNTR', 'approach')).toBe('Houston Center');
  });
});
