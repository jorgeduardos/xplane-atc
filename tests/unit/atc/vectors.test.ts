import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { frequencyOwner, ownerForKhz } from '../../../src/core/ai/context';
import { AtcEngine } from '../../../src/core/atc/AtcEngine';
import { ATC_TOOLS } from '../../../src/core/ai/tools/atc';
import { ToolRouter } from '../../../src/core/ai/tools/router';
import type { AtcWorld, IssuedBy } from '../../../src/core/atc/types';
import {
  finalFrame,
  interceptHeading,
  planVectorsToFinal,
  type FinalCourse,
} from '../../../src/core/atc/vectors';
import type { FlightPhase } from '../../../src/core/events/types';
import type { FlightPlan } from '../../../src/core/flightplan/types';
import { destination, type LatLon } from '../../../src/core/geo/geo';
import { MvaIndex, type MvaChart } from '../../../src/core/mva/MvaIndex';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import type { NormalizedTelemetry } from '../../../src/shared/telemetry';
import { frame } from '../../helpers/flightGen';
import { PLAN } from '../flightstate/synthetic-world';

// Synthetic navdata (fixtures/navdata-synthetic, invented values): ZZAA RNAV
// 09 "R09": final ZZINT → ZZFAF (-30,-20.11, at or above 1600) → RW09
// (-30,-20.01), vertical path 3.00°. Final course 090 true; the FAF is 5.2 nm
// from the threshold, so the approach gate is 1 nm outside the FAF and the
// join point at least 3 nm outside. APP 125.000, TWR 118.000.
// MVA charts below are invented test areas around it (not FAA data).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-vec-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const box = (lon0: number, lat0: number, lon1: number, lat1: number): LatLon[] => [
  { lon: lon0, lat: lat0 },
  { lon: lon1, lat: lat0 },
  { lon: lon1, lat: lat1 },
  { lon: lon0, lat: lat1 },
  { lon: lon0, lat: lat0 },
];
const chart = (sectors: MvaChart['sectors']): MvaIndex =>
  new MvaIndex([
    {
      schema: 1,
      id: 'c'.repeat(16),
      label: 'ZZZ TEST',
      version: null,
      facility: 'ZZZ',
      chart: 'TEST',
      sourceFile: 'synthetic',
      sha256: '0'.repeat(64),
      importedAtMs: 0,
      sectors,
    },
  ]);
/** One 2000 ft sector over the whole area. */
const MVA_2000 = chart([
  { name: 'A', floorFt: 2000, exterior: box(-21, -31, -19, -29), holes: [] },
]);

const PLANV: FlightPlan = {
  ...PLAN,
  destination: 'ZZAA',
  departureRunway: '27',
  arrivalRunway: null,
  approach: { ident: 'R09', transition: null },
  waypoints: [PLAN.waypoints[0]!, { ...PLAN.waypoints[0]!, via: 'ADES' }],
};

interface W {
  now: number;
  t: NormalizedTelemetry;
  phase: FlightPhase | null;
  plan: FlightPlan;
  mva: MvaIndex | null;
}
let w: W;

function tel(o: {
  lat?: number;
  lon?: number;
  alt?: number;
  hdg?: number;
  ground?: boolean;
  com1: number;
  magVar?: number | null;
}): NormalizedTelemetry {
  const f = frame({
    seq: 1,
    mono: 0,
    pos: { lat: o.lat ?? -30, lon: o.lon ?? -20 },
    alt: o.alt ?? 100,
    agl: (o.alt ?? 100) - 100,
    vs: 0,
    hdg: o.hdg ?? 90,
    gs: o.ground === false ? 100 : 0,
    onGround: o.ground ?? true,
    paused: false,
    stale: false,
    com1: o.com1,
    code: '4444',
    mode: 'alt',
  });
  return { ...f, motion: { ...f.motion, magVarDeg: o.magVar === undefined ? 0 : o.magVar } };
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
    mva: () => w.mva,
  };
}

const CS = 'Tango Echo Sierra Tango one';
const APP = 125000;
const FAF = { lat: -30, lon: -20.11 };
/** `outNm` west of the FAF on the extended final, `northNm` north of it. */
const at = (outNm: number, northNm: number): LatLon =>
  destination(destination(FAF, 270, outNm), northNm >= 0 ? 0 : 180, Math.abs(northNm));

/** IFR clearance read back, then airborne with approach at `p`, 3000 ft. */
function inbound(p: LatLon, hdg = 90): AtcEngine {
  const e = new AtcEngine(world(), () => 0.5);
  w.phase = 'preflight';
  w.t = tel({ com1: 121000 });
  const r = e.issueIfrClearance();
  if (!r.ok) throw new Error(r.reasons.join());
  e.recordReadback(
    { altitudeFt: 3000, squawk: '4444', frequencyKhz: 125000, fix: null, runway: null },
    null,
  );
  w.phase = 'arrival';
  w.t = tel({ com1: APP, lat: p.lat, lon: p.lon, alt: 3000, hdg, ground: false });
  e.notePilotTransmission();
  return e;
}

beforeEach(() => {
  w = { now: 1_000_000, t: tel({ com1: 121000 }), phase: 'preflight', plan: PLANV, mva: MVA_2000 };
});

const FC: FinalCourse = {
  approachIdent: 'R09',
  faf: { ident: 'ZZFAF', ...FAF, altFt: 1600 },
  courseTrueDeg: 90,
  gateNm: 1,
  vpaDeg: 3,
};

describe('vector geometry', () => {
  it('intercept headings: multiples of 5, 20°-30° toward the course', () => {
    // course 137 mag: from the left of the inbound course 165 (28°); from the right 110 (27°)
    const f = { ...FC, courseTrueDeg: 140 };
    expect(interceptHeading(f, 1, 3)).toMatchObject({ magDeg: 165, angleDeg: 28 });
    expect(interceptHeading(f, -1, 3)).toMatchObject({ magDeg: 110, angleDeg: 27 });
    expect(interceptHeading(FC, 1, 0).magDeg).toBe(120);
    expect(interceptHeading({ ...FC, courseTrueDeg: 350 }, 1, 0).magDeg).toBe(20);
  });

  it('joins at least 2 nm outside the gate, at the MVA or the FAF altitude', () => {
    const p = planVectorsToFinal(at(10, 3), FC, 0, MVA_2000);
    if (typeof p === 'string') throw new Error(p);
    expect(p.step.kind).toBe('intercept');
    expect(p.step.joinNm).toBeCloseTo(10 - 3 / Math.tan(Math.PI / 6), 1);
    expect(p.altFt).toBe(2000);
    // Too close in for a 30° intercept outside 3 nm: position first
    const q = planVectorsToFinal(at(4, 4), FC, 0, MVA_2000);
    if (typeof q === 'string') throw new Error(q);
    expect(q.step.kind).toBe('position');
    expect(q.step.joinNm).toBe(4);
    // The FAF altitude when the MVA is lower
    const low = chart([{ name: 'L', floorFt: 1200, exterior: box(-21, -31, -19, -29), holes: [] }]);
    const r = planVectorsToFinal(at(10, 3), FC, 0, low);
    expect(typeof r !== 'string' && r.altFt).toBe(1600);
  });

  it('never intercepts above the glidepath: a high MVA moves the join out', () => {
    const high = chart([
      { name: 'H', floorFt: 3500, exterior: box(-21, -31, -19, -29), holes: [] },
    ]);
    const p = planVectorsToFinal(at(10, 3), FC, 0, high);
    if (typeof p === 'string') throw new Error(p);
    // (3500 - 1600) / 318.4 ft per nm = 5.97 nm
    expect(p.altFt).toBe(3500);
    expect(p.step.joinNm).toBeGreaterThanOrEqual(5.97);
  });

  it('no plan when any point of the path is outside the imported charts', () => {
    const part = chart([
      { name: 'P', floorFt: 2000, exterior: box(-20.25, -31, -19, -29), holes: [] },
    ]);
    expect(planVectorsToFinal(at(10, 3), FC, 0, part)).toMatch(/no imported MVA chart covers/);
  });
});

describe('vectors to final (engine)', () => {
  it('direct intercept: position, heading, altitude until established, approach', () => {
    const e = inbound(at(10, 3));
    const r = e.vectorsToFinal(null);
    expect(r.ok && r.clearance.say).toBe(
      `${CS}, one zero miles from ZZFAF, turn right heading one two zero, descend and maintain two thousand until established on the final approach course, cleared RNAV runway niner approach.`,
    );
    expect(r.ok && r.clearance.required).toEqual(['heading', 'altitude', 'approach']);
    expect(e.active()).toMatchObject({
      headingDeg: 120,
      altitudeFt: 2000,
      approach: { name: 'RNAV (GPS) RWY 09', fix: null },
      onProcedure: false,
    });
    expect(e.stateTag()).toMatch(/until established on the final approach course/);
  });

  it('readback: the heading is checked; a wrong one is corrected', () => {
    const e = inbound(at(10, 3));
    e.vectorsToFinal(null);
    const rb = e.recordReadback(
      {
        altitudeFt: 2000,
        squawk: null,
        frequencyKhz: null,
        fix: null,
        runway: null,
        approach: 'RNAV 9',
        headingDeg: 130,
      },
      null,
    );
    expect(rb?.say).toBe(`${CS}, negative, turn right heading one two zero.`);
  });

  it('refuses without MVA charts or magnetic variation', () => {
    w.mva = null;
    const r = inbound(at(10, 3)).vectorsToFinal(null);
    expect(!r.ok && r.reasons.join()).toMatch(/MVA charts; none are imported/);
    w.mva = MVA_2000;
    const e = inbound(at(10, 3));
    w.t = { ...w.t, motion: { ...w.t.motion, magVarDeg: null } };
    const r2 = e.vectorsToFinal(null);
    expect(!r2.ok && r2.reasons.join()).toMatch(/magnetic variation/);
  });

  it('clear_approach off the route falls back to vectors when charts exist', () => {
    const r = inbound(at(10, 3)).clearApproach('RNAV 9');
    expect(r.ok && r.clearance.say).toMatch(/turn right heading one two zero.*until established/);
  });

  it('flies a positioning vector, then the engine turns the aircraft to final', () => {
    // East of the field, on the wrong side: needs a positioning heading first.
    let p = destination({ lat: -30, lon: -20.01 }, 90, 8);
    const e = inbound(p, 270);
    const r = e.vectorsToFinal(null);
    expect(r.ok && r.clearance.kind).toBe('heading');
    expect(r.ok && r.clearance.say).toMatch(
      /^Tango Echo Sierra Tango one, (turn (left|right)|fly) heading .+, descend and maintain two thousand, vectors for RNAV runway niner approach\.$/,
    );
    expect(e.stateTag()).toMatch(/vectoring for R09/);
    const ack = (hdg: number, alt: number | null) =>
      e.recordReadback(
        {
          altitudeFt: alt,
          squawk: null,
          frequencyKhz: null,
          fix: null,
          runway: null,
          approach: 'RNAV 9',
          headingDeg: hdg,
        },
        null,
      );
    expect(ack(e.active().headingDeg!, 2000)?.clearance.status).toBe('read_back_ok');

    // Fly the assigned heading at 100 kt, 5 s steps, until established.
    const says: string[] = [];
    for (let i = 0; i < 1200 && !e.active().onProcedure; i++) {
      const hdg = e.active().headingDeg ?? 90;
      p = destination(p, hdg, (100 * 5) / 3600);
      w.now += 5000;
      w.t = tel({ com1: APP, lat: p.lat, lon: p.lon, alt: 2000, hdg, ground: false });
      for (const t of e.tick()) {
        says.push(t.say);
        const c = e.all().at(-1)!;
        if (c.status === 'transmitted')
          ack(
            (c.slots['heading'] as { deg: number }).deg,
            (c.slots['altitude'] as { ft: number } | undefined)?.ft ?? null,
          );
      }
    }
    const intercept = says.find((s) => /cleared RNAV runway niner approach/.test(s));
    expect(intercept).toMatch(
      /turn (left|right) heading .*maintain two thousand until established/,
    );
    // Joined at least 3 nm outside the FAF, then established: heading released, procedure on.
    const { outNm } = finalFrame(p, FC);
    expect(outNm).toBeGreaterThan(2);
    expect(e.active()).toMatchObject({ headingDeg: null, onProcedure: true });
    expect(says.some((s) => /check altitude/.test(s))).toBe(false);
  });

  it('starts vectors by itself for a filed approach without a transition', () => {
    const e = inbound(at(12, 6));
    w.now += 1000;
    const tasks = e.tick();
    expect(tasks.map((t) => t.reason)).toContain('approach.vectors');
  });

  it('auto vectors wait on the filed route while the first heading would be a long leg', () => {
    // 14 nm east of the field, final from the west: the positioning leg would
    // be ~28 nm (the live KCLL case: 20 minutes on one heading, no word from ATC).
    const e = inbound(at(-20, 0), 270);
    w.now += 1000;
    expect(e.tick().map((t) => t.reason)).not.toContain('approach.vectors');
    expect(e.active().headingDeg).toBeNull();
    // Close in (within 12 nm of the field): start regardless.
    const p = at(-15, 0);
    w.t = tel({ com1: APP, lat: p.lat, lon: p.lon, alt: 3000, hdg: 270, ground: false });
    w.now += 1000;
    expect(e.tick().map((t) => t.reason)).toContain('approach.vectors');
  });

  it('a vector that was never transmitted is cancelled and issued again', () => {
    const e = inbound(at(12, 6));
    w.now += 1000;
    const [t] = e.tick().filter((x) => x.reason === 'approach.vectors');
    expect(t?.clearanceId).toBeDefined();
    e.taskDropped(t!); // e.g. expired while the pilot was on another frequency
    expect(e.all().find((c) => c.id === t!.clearanceId)?.status).toBe('cancelled');
    w.now += 1000;
    expect(e.tick().map((x) => x.reason)).toContain('approach.vectors');
  });

  it('vectoring continues once the pilot answered, even if no readback was recorded', () => {
    const e = inbound(at(12, 6));
    w.now += 1000;
    e.tick();
    w.now += 8000;
    e.notePilotTransmission(); // readback the model failed to record
    expect(e.all().at(-1)?.status).toBe('transmitted');
    // Fly on toward the final: the intercept still comes.
    let p = at(12, 6);
    const reasons: string[] = [];
    for (let i = 0; i < 400 && !reasons.includes('approach.vectors.intercept'); i++) {
      const hdg = e.active().headingDeg ?? 90;
      p = destination(p, hdg, (100 * 5) / 3600);
      w.now += 5000;
      w.t = tel({ com1: APP, lat: p.lat, lon: p.lon, alt: 2000, hdg, ground: false });
      for (const x of e.tick()) {
        reasons.push(x.reason);
        e.notePilotTransmission();
      }
    }
    expect(reasons).toContain('approach.vectors.intercept');
  });

  it('airborne: the IFR clearance is not read out again', () => {
    const e = inbound(at(12, 6));
    const r = e.issueIfrClearance();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons.join()).toMatch(/airborne/);
  });

  it('cleared direct ends vectoring', () => {
    const e = inbound(destination({ lat: -30, lon: -20.01 }, 90, 8), 270);
    e.vectorsToFinal(null);
    expect(e.active().headingDeg).not.toBeNull();
    w.plan = {
      ...PLANV,
      waypoints: [
        PLANV.waypoints[0]!,
        {
          ident: 'ZZFAF',
          kind: 'fix',
          region: 'ZZ',
          navaidType: null,
          ...FAF,
          via: 'DCT',
          altFt: null,
        },
        PLANV.waypoints[1]!,
      ],
    };
    expect(e.clearDirect('ZZFAF').ok).toBe(true);
    expect(e.active().headingDeg).toBeNull();
    expect(e.stateTag()).not.toMatch(/vectoring/);
  });
});

describe('descents checked against the MVA ahead', () => {
  it('allows a descent at or above the MVA on the next 3 minutes, refuses below', () => {
    const e = inbound(at(15, 0));
    expect(e.assignAltitude(2000).ok).toBe(true);
    const low = e.assignAltitude(1500);
    expect(!low.ok && low.reasons.join()).toMatch(
      /below the minimum vectoring altitude ahead \(2000 ft\)/,
    );
  });
});

describe('vectors after a clearance via a published fix', () => {
  it('replaces the fix clearance; a repeated request repeats the vector clearance', () => {
    const e = inbound(at(10, 3));
    w.plan = {
      ...PLANV,
      approach: { ident: 'R09', transition: 'ZZIAF' },
      waypoints: [
        PLANV.waypoints[0]!,
        {
          ident: 'ZZIAF',
          kind: 'fix',
          region: 'ZZ',
          navaidType: null,
          lat: -30.2,
          lon: -20.2,
          via: 'DCT',
          altFt: null,
        },
        PLANV.waypoints[1]!,
      ],
    };
    expect(e.clearApproach(null).ok).toBe(true);
    expect(e.active().approach?.fix).toBe('ZZIAF');
    const v = e.vectorsToFinal(null);
    expect(v.ok && v.clearance.say).toMatch(/until established/);
    expect(e.active().approach?.fix).toBeNull();
    const again = e.vectorsToFinal(null);
    expect(again.ok && again.reissued).toBe(true);
  });
});

describe('readback replies', () => {
  it('a correct approach-clearance readback ends the turn silently; a wrong one is corrected', () => {
    const e = inbound(at(10, 3));
    e.vectorsToFinal(null);
    const router = new ToolRouter(
      ATC_TOOLS,
      { nowMs: () => w.now, atc: () => e } as never,
      new Set(['read', 'mutation']),
    );
    const wrong = JSON.parse(
      router.execute(
        'record_pilot_readback',
        '{"heading_deg":130,"altitude_ft":2000,"approach":"RNAV 9"}',
      ),
    );
    expect(wrong.end_turn).toBeUndefined();
    expect(wrong.data.say).toBe(`${CS}, negative, turn right heading one two zero.`);
    const ok = JSON.parse(
      router.execute(
        'record_pilot_readback',
        '{"heading_deg":120,"altitude_ft":2000,"approach":"RNAV 9"}',
      ),
    );
    expect(ok).toMatchObject({ ok: true, end_turn: true, data: { result: 'correct', say: null } });
  });
});
