import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerForKhz } from '../../src/core/ai/context';
import { airportFrequency, facilityFrequencyNear } from '../../src/core/atc/handoffs';
import { parseMetarFile } from '../../src/core/weather/metar';
import { spokenApproach, wordsMatchApproach } from '../../src/core/atc/approach';
import { resolveApproach } from '../../src/core/flightstate/context';
import { spokenFacility } from '../../src/core/atc/phraseology';
import { distanceNm } from '../../src/core/geo/geo';
import { openNavDb } from '../../src/core/navdata/db';
import { importNavData } from '../../src/core/navdata/importer';
import { approachParts } from '../../src/core/navdata/parsers/cifp';
import { resolveNavDataPaths } from '../../src/core/navdata/paths';
import { NavDataRepository } from '../../src/core/navdata/repository';
import {
  buildFlightPlan,
  FlightPlanRequestSchema,
  fmsToPlan,
  parseFms,
  parseRoute,
  routeLookup,
  writeFms,
} from '../../src/core/flightplan';
import scenarioPlan from '../../fixtures/flightplans/n31634-kdwh-kgls.json';
import { destination } from '../../src/core/geo/geo';
import { buildFlightContext, FlightStateEngine } from '../../src/core/flightstate';
import { EventBus } from '../../src/core/events/EventBus';
import { generateFlight } from '../helpers/flightGen';
import { finalCourse, planVectorsToFinal } from '../../src/core/atc/vectors';
import { parseMvaAixm } from '../../src/core/mva/aixm';
import { MvaIndex } from '../../src/core/mva/MvaIndex';

// Opt-in: XPLANE_ROOT=/path/to/X-Plane\ 12 npm test
// Expected values = ATC_ENGINE.md §7 scenario table, which was read from the
// installed AIRAC 2406 default data (apt.dat, earth_fix.dat, CIFP/KGLS.dat,
// atc.dat, airspace.txt). If the user installs a different cycle these may
// legitimately change: update §7 from the data, never from memory.
const root = process.env['XPLANE_ROOT'];
const enabled = !!root && existsSync(join(root, 'Resources/default data/earth_fix.dat'));
const mvaDir = process.env['MVA_DIR'];

describe.skipIf(!enabled)('installed X-Plane navdata: test scenario (ATC_ENGINE §7)', () => {
  let dir: string;
  let db: ReturnType<typeof openNavDb>;
  let repo: NavDataRepository;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'navdb-int-'));
    const paths = resolveNavDataPaths(root as string);
    db = openNavDb(join(dir, 'nav.db'));
    await importNavData(db, paths);
    repo = new NavDataRepository(db, paths.cifpDir);
  }, 120_000);
  afterAll(() => {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('imports with a recorded cycle', () => {
    expect(repo.navCycle()).toMatch(/^\d{4}$/);
    for (const d of repo.datasets()) expect(d.rows).toBeGreaterThan(0);
  });

  it('KDWH runway 17R and frequencies', () => {
    const a = repo.airport('KDWH')!;
    expect(a).not.toBeNull();
    // apt.dat: physical runway end + displaced threshold (m).
    const end = a.runways.flatMap((r) => r.ends).find((e) => e.ident === '17R')!;
    expect(end.lat).toBeCloseTo(30.073314, 6);
    expect(end.lon).toBeCloseTo(-95.554814, 6);
    expect(end.displacedThresholdM).toBe(307);
    expect(end.headingTrueDeg).toBeCloseTo(172.8, 1);
    // CIFP: landing threshold (the point the mock scenario starts at). It must lie
    // the displaced distance down the runway from the apt.dat end.
    const thr = repo.cifp('KDWH')!.runways.find((r) => r.ident === 'RW17R')!;
    expect(thr.lat).toBeCloseTo(30.070566666666668, 6);
    expect(thr.lon).toBeCloseTo(-95.55441111111111, 6);
    expect(thr.thresholdElevationFt).toBe(152);
    expect(thr.displacedThresholdFt).toBe(1007);
    expect(distanceNm(end, thr) * 1852).toBeCloseTo(307, -1);
    const khz = (kind: string) => a.frequencies.filter((f) => f.kind === kind).map((f) => f.khz);
    expect(khz('atis')).toContain(128375);
    expect(khz('delivery')).toContain(119450);
    expect(khz('ground')).toContain(121800);
    expect(khz('tower')).toEqual(expect.arrayContaining([118400, 127400]));
    expect(khz('departure')).toContain(119700);
  });

  it('KGLS elevation: apt.dat (scenery) vs earth_aptmeta (ARINC) kept separately', () => {
    const a = repo.airport('KGLS')!;
    expect(a.elevationFt).toBe(0); // apt.dat header row
    expect(a.navMeta?.elevationFt).toBe(6); // earth_aptmeta.dat, matches ATC_ENGINE §7
    expect(a.navMeta?.transitionAltFt).toBe(18000);
  });

  it('FOMAH resolves near KGLS', () => {
    const kgls = repo.airport('KGLS')!;
    const [w] = repo.resolveWaypoint('FOMAH', kgls);
    expect(w).toBeDefined();
    expect(w!.lat).toBeCloseTo(29.324111, 5);
    expect(w!.lon).toBeCloseTo(-95.166422, 5);
    expect(distanceNm(kgls, w!)).toBeLessThan(30);
  });

  it('KGLS RNAV (GPS) 14 via FOMAH: UCENU +3000, SWANE FAF +1800, RW14 MAP, hold at DELVE', () => {
    const p = repo.procedure('KGLS', 'APPCH', 'R14')!;
    expect(p.name).toBe('RNAV (GPS) RWY 14');
    const parts = approachParts(p);
    const fomah = parts.transitions.find((t) => t.name === 'FOMAH')!;
    expect(fomah.legs.map((l) => l.fix)).toEqual(['FOMAH', 'UCENU']);
    expect(fomah.legs[0]!.roles.iaf).toBe(true);
    const [ucenu, swane, rw] = parts.final;
    expect(ucenu).toMatchObject({
      fix: 'UCENU',
      altitudeDescription: '+',
      altitude1: { ft: 3000 },
    });
    expect(swane).toMatchObject({
      fix: 'SWANE',
      altitudeDescription: '+',
      altitude1: { ft: 1800 },
    });
    expect(swane!.roles.faf).toBe(true);
    expect(rw!.fix).toBe('RW14');
    expect(rw!.roles.map).toBe(true);
    const hold = parts.missed.find((l) => l.pathTerminator === 'HM')!;
    expect(hold.fix).toBe('DELVE');
  });

  it('ATC ownership around KDWH', () => {
    const a = repo.airport('KDWH')!;
    const low = repo.facilitiesAt(a, 1000).map((h) => h.facility);
    expect(low[0]).toMatchObject({ facilityId: 'KDWH', role: 'twr' });
    expect(low[0]!.frequenciesKhz).toEqual(expect.arrayContaining([118400, 127400]));
    const above = repo.facilitiesAt(a, 3000).map((h) => h.facility);
    expect(above.find((f) => f.role === 'tracon')?.frequenciesKhz).toContain(119700);
    expect(repo.airspacesAt(a, 1000, a.elevationFt).map((s) => s.cls)).toContain('D');
  });

  it('handoff targets (Phase 4 part 2): departure 119.7 and KGLS approach 134.45', () => {
    const dwh = repo.airport('KDWH')!;
    const gls = repo.airport('KGLS')!;
    const dep = ownerForKhz(repo, 119700, dwh)!;
    expect(dep).toMatchObject({ kind: 'facility', role: 'tracon', name: 'HOUSTON' });
    expect(spokenFacility(dep.name, dep.role, 'departure')).toBe('Houston Departure');
    const app = airportFrequency(repo, 'KGLS', ['approach', 'departure'])!;
    expect(app.khz).toBe(134450);
    const appOwner = ownerForKhz(repo, app.khz, gls)!;
    expect(appOwner).toMatchObject({ kind: 'airport', airport: 'KGLS', role: 'approach' });
    expect(spokenFacility(appOwner.name, appOwner.role)).toBe('Houston Approach');
    const tracon = repo.facilitiesAt(dwh, 3000).find((h) => h.facility.role === 'tracon')!.facility;
    expect(facilityFrequencyNear(repo, tracon, dwh)).toBe(119700);
    const gnd = airportFrequency(repo, 'KGLS', ['ground'])!;
    expect(gnd.khz).toBe(118625);
  });

  it('KCLL: clean facility names, no ATC on ATIS/UNICOM, approach answered at 60 nm (D-022)', () => {
    const cll = repo.airport('KCLL')!;
    const name = (khz: number, p: { lat: number; lon: number } = cll) => {
      const o = ownerForKhz(repo, khz, p);
      return o ? spokenFacility(o.name, o.role) : null;
    };
    expect(name(134300)).toBe('Houston Approach'); // apt.dat "HOUSTON APP/ DEP"
    expect(name(128700)).toBe('Easterwood Ground'); // apt.dat "GND/ CLNC DEV"
    expect(name(118500)).toBe('Easterwood Tower');
    expect(name(126850)).toBeNull(); // ATIS
    expect(name(122950)).toBeNull(); // UNICOM
    // 45 nm south-east of KCLL, still inside the 60 nm approach radius
    expect(name(134300, { lat: cll.lat - 0.5, lon: cll.lon + 0.55 })).toBe('Houston Approach');
  });

  it('Phase 5 approach data: KGLS RNAV 14 via FOMAH, KCLL ILS 35 spoken names', () => {
    const r14 = repo.procedure('KGLS', 'APPCH', 'R14')!;
    expect(spokenApproach(r14.name)).toBe('RNAV runway one four');
    const parts = approachParts(r14);
    expect(parts.transitions.map((t) => t.legs[0]?.fix).sort()).toEqual(['BOBLE', 'FOMAH']);
    const missedHold = parts.missed.filter((l) => /^H[AFM]$/.test(l.pathTerminator)).at(-1)?.fix;
    expect(missedHold).toBe('DELVE'); // not an IAF: a second approach needs vectors (MVA)
    const g = resolveApproach(repo, repo.airport('KGLS')!, 'R14', 'FOMAH');
    expect(g.approach?.fixes.map((f) => f.ident)).toEqual(['FOMAH', 'UCENU', 'SWANE', 'RW14']);
    expect(g.approach?.fixes[0]?.minAltFt).toBeNull(); // no altitude at FOMAH in CIFP
    expect(spokenApproach(repo.procedure('KCLL', 'APPCH', 'I35')!.name)).toBe(
      'ILS runway three five',
    );
    expect(wordsMatchApproach('RNAV 14', r14.name)).toBe(true);
  });

  it("parses X-Plane's newest real-weather METAR file, if present", () => {
    const dir = join(root as string, 'Output', 'real weather');
    const files = existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => /^metar-.*\.txt$/.test(f))
          .sort()
      : [];
    if (!files.length) return;
    const m = parseMetarFile(readFileSync(join(dir, files.at(-1)!), 'utf8'));
    expect(m.size).toBeGreaterThan(1000);
    for (const icao of ['KCLL', 'KDWH', 'KGLS']) {
      const r = m.get(icao);
      if (r) expect(r.altimeterInHg).toBeGreaterThan(28);
    }
  });

  // Also needs the real FAA I90 MVA files: MVA_DIR=~/Downloads/mva (D-024, D-025).
  it('KCLL ILS 35: FAF ROWDY "at or above 2000" from altitude code H (glideslope 1968)', () => {
    const g = resolveApproach(repo, repo.airport('KCLL')!, 'I35', null);
    expect(g.issue).toBeNull();
    const faf = g.approach!.fixes.find((f) => f.roles.includes('FAF'));
    expect(faf).toMatchObject({ ident: 'ROWDY', minAltFt: 2000 });
  });

  it.skipIf(!mvaDir)('vectors to every KCLL approach with the I90 MVA charts', () => {
    const charts = ['FUS3', 'FUS5'].map((c) => {
      const p = parseMvaAixm(readFileSync(join(mvaDir!, `I90_MVA_${c}.xml`), 'utf8'));
      return {
        schema: 1 as const,
        id: '0'.repeat(16),
        label: `I90 ${c}`,
        version: p.version,
        facility: p.facility,
        chart: p.chart,
        sourceFile: c,
        sha256: '0'.repeat(64),
        importedAtMs: 0,
        sectors: p.sectors,
      };
    });
    const mva = new MvaIndex(charts);
    const kcll = repo.airport('KCLL')!;
    expect(mva.at(kcll)?.floorFt).toBe(2000);
    const procs = repo.approaches('KCLL');
    expect(procs.map((p) => p.ident).sort()).toEqual([
      'B17',
      'D29',
      'I35',
      'R11',
      'R17',
      'R29',
      'R35',
      'S11',
      'T11',
    ]);
    for (const proc of procs) {
      const g = resolveApproach(repo, kcll, proc.ident, null);
      const vpa = approachParts(proc)
        .final.map((l) => l.verticalAngleDeg)
        .find((v): v is number => v !== null);
      const fc = finalCourse(g.approach!, vpa === undefined ? null : Math.abs(vpa));
      if (typeof fc === 'string') throw new Error(`${proc.ident}: ${fc}`);
      for (const brg of [0, 90, 180, 270]) {
        const p = planVectorsToFinal(destination(kcll, brg, 15), fc, 3, mva);
        if (typeof p === 'string') throw new Error(`${proc.ident} from ${brg}: ${p}`);
        expect(p.altFt).toBeGreaterThanOrEqual(Math.max(p.mvaFt, fc.faf.altFt));
        expect(p.step.joinNm).toBeGreaterThanOrEqual(fc.gateNm + 2);
      }
    }
  });

  it.skipIf(!mvaDir)('vectors to KGLS RNAV 14 with the I90 MVA charts', () => {
    const charts = ['FUS3', 'FUS5'].map((c) => {
      const p = parseMvaAixm(readFileSync(join(mvaDir!, `I90_MVA_${c}.xml`), 'utf8'));
      return {
        schema: 1 as const,
        id: '0'.repeat(16),
        label: `I90 ${c}`,
        version: p.version,
        facility: p.facility,
        chart: p.chart,
        sourceFile: c,
        sha256: '0'.repeat(64),
        importedAtMs: 0,
        sectors: p.sectors,
      };
    });
    const mva = new MvaIndex(charts);
    const kgls = repo.airport('KGLS')!;
    const proc = repo.procedure('KGLS', 'APPCH', 'R14')!;
    const vpa = approachParts(proc)
      .final.map((l) => l.verticalAngleDeg)
      .find((v): v is number => v !== null);
    expect(vpa).toBe(-3);
    const g = resolveApproach(repo, kgls, 'R14', null);
    const fc = finalCourse(g.approach!, Math.abs(vpa!));
    if (typeof fc === 'string') throw new Error(fc);
    expect(fc.faf).toMatchObject({ ident: 'SWANE', altFt: 1800 });
    expect(fc.gateNm).toBe(1);
    // CIFP magnetic course 138 vs the computed true course: about 2° east variation
    expect(fc.courseTrueDeg - 138).toBeGreaterThan(1);
    expect(fc.courseTrueDeg - 138).toBeLessThan(4);
    for (const [brg, d] of [
      [315, 20],
      [0, 15],
      [90, 12],
      [225, 10],
      [270, 15],
    ] as const) {
      const p = planVectorsToFinal(destination(kgls, brg, d), fc, 2, mva);
      if (typeof p === 'string') throw new Error(p);
      expect(p.altFt).toBeGreaterThanOrEqual(Math.max(p.mvaFt, 1800));
      expect(p.altFt % 100).toBe(0);
      expect(p.step.joinNm).toBeGreaterThanOrEqual(3);
      // at or below the 3° path at the join point
      expect(p.altFt).toBeLessThanOrEqual(1800 + p.step.joinNm * 318.5);
    }
  });
});

describe.skipIf(!enabled)('installed X-Plane navdata: flight plans', () => {
  let dir: string;
  let db: ReturnType<typeof openNavDb>;
  let repo: NavDataRepository;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'navdb-fp-'));
    const paths = resolveNavDataPaths(root as string);
    db = openNavDb(join(dir, 'nav.db'));
    await importNavData(db, paths);
    repo = new NavDataRepository(db, paths.cifpDir);
  }, 120_000);
  afterAll(() => {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('KCLL: scenery 16/34 and 10/28 carry the CIFP names 17/35 and 11/29 (D-027)', () => {
    // apt.dat (Global Airports) still has 16/34, 10/28; CIFP KCLL.dat RW17 is at
    // N30°35'47.90" W096°21'46.28", the apt.dat 16 threshold.
    const rw = repo
      .airport('KCLL')!
      .runways.map((r) =>
        r.ends.map((e) => `${e.ident}${e.sceneryIdent ? `(${e.sceneryIdent})` : ''}`).join('/'),
      );
    expect(rw.sort()).toEqual(['11(10)/29(28)', '17(16)/35(34)', '4/22']);
    const req = FlightPlanRequestSchema.parse({
      ...scenarioPlan,
      destination: 'KCLL',
      arrivalRunway: '17',
      approach: { ident: 'RNAV 17', transition: null },
      routeText: 'DCT',
    });
    const { plan, issues } = buildFlightPlan(
      routeLookup(repo),
      routeLookup(repo),
      req,
      repo.navCycle(),
    );
    expect(issues.filter((i) => i.kind === 'unknown_runway')).toEqual([]);
    expect(plan?.approach?.ident).toBe('R17'); // chart name → CIFP ident
  });

  it('builds the N31634 scenario plan from the fixture', () => {
    const req = FlightPlanRequestSchema.parse(scenarioPlan);
    const { plan, issues } = buildFlightPlan(
      routeLookup(repo),
      routeLookup(repo),
      req,
      repo.navCycle(),
    );
    expect(issues).toEqual([]);
    expect(plan!.waypoints.map((w) => `${w.ident}:${w.via}`)).toEqual([
      'KDWH:ADEP',
      'FOMAH:DCT',
      'KGLS:ADES',
    ]);
    expect(plan!.waypoints[1]).toMatchObject({
      kind: 'fix',
      lat: 29.324111111,
      lon: -95.166422222,
    });
    // .fms round trip, checked against navdata
    const fms = writeFms(plan!);
    expect(fms).toContain('APP R14\nAPPTRANS FOMAH');
    const back = parseFms(fms);
    expect(back.errors).toEqual([]);
    expect(fmsToPlan(back.file!, routeLookup(repo)).warnings).toEqual([]);
  });

  it('reports unknown procedures, transitions and runways', () => {
    const req = FlightPlanRequestSchema.parse({
      ...scenarioPlan,
      departureRunway: '99',
      approach: { ident: 'R14', transition: 'NOPE1' },
    });
    const { plan, issues } = buildFlightPlan(routeLookup(repo), routeLookup(repo), req, null);
    expect(plan).toBeNull();
    expect(issues.map((i) => i.kind).sort()).toEqual(['unknown_runway', 'unknown_transition']);
  });

  it('expands real airways near Houston (cases derived from the installed data)', () => {
    const kdwh = repo.airport('KDWH')!;
    const chains = db
      .prepare(
        `SELECT a.name AS name, a.from_ident AS a, a.from_region AS ar, a.to_ident AS b, b.to_ident AS c, b.to_region AS cr
         FROM airways a JOIN airways b ON a.name = b.name AND a.to_ident = b.from_ident AND a.to_region = b.from_region
         WHERE a.direction = 'N' AND b.direction = 'N' AND a.from_region = 'K4' AND a.from_ident <> b.to_ident
         LIMIT 400`,
      )
      .all() as { name: string; a: string; ar: string; b: string; c: string; cr: string }[];
    const near = chains.filter((ch) => {
      const [w] = repo
        .resolveWaypoint(ch.a, kdwh)
        .filter((x) => x.kind !== 'airport' && x.region === ch.ar);
      return w !== undefined && distanceNm(kdwh, w) < 150;
    });
    expect(near.length).toBeGreaterThan(0);
    let checked = 0;
    for (const ch of near.slice(0, 10)) {
      const r = parseRoute(routeLookup(repo), 'KDWH', 'KGLS', `${ch.a} ${ch.name} ${ch.c}`);
      const blocking = r.issues.filter((i) => i.kind !== 'far_from_previous');
      if (blocking.length) continue; // e.g. the airway has duplicate ident runs; covered by issue reporting
      const ids = r.waypoints.map((w) => w.ident);
      expect(ids[1]).toBe(ch.a);
      expect(ids).toContain(ch.c);
      expect(r.waypoints.filter((w) => w.via === ch.name).length).toBeGreaterThanOrEqual(2);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('flight-state golden: synthetic trajectory over the real KDWH 17R → FOMAH → RNAV 14 plan', () => {
    const lookup = routeLookup(repo);
    const { plan } = buildFlightPlan(
      lookup,
      lookup,
      FlightPlanRequestSchema.parse(scenarioPlan),
      repo.navCycle(),
    );
    const ctx = buildFlightContext(repo, plan);
    expect(ctx.issues).toEqual([]);
    expect(ctx.approach!.fixes.find((f) => f.ident === 'UCENU')!.roles).toEqual(['IF', 'FACF']);
    expect(ctx.approach!.fixes.map((f) => `${f.ident}:${f.role}`)).toEqual([
      'FOMAH:IAF',
      'UCENU:IF',
      'SWANE:FAF',
      'RW14:MAP',
    ]);
    // All positions below come from the installed navdata (no literals).
    const dep = ctx.departure!;
    const r17 = dep.runways.flatMap((r) => r.ends).find((e) => e.ident === '17R')!;
    const des = ctx.destination!;
    const r14 = des.runways.flatMap((r) => r.ends).find((e) => e.ident === '14')!;
    const fix = (id: string) => ctx.approach!.fixes.find((f) => f.ident === id)!;
    const start = destination(r17, r17.headingTrueDeg, 0.1);
    const frames = generateFlight(
      {
        pos: start,
        altFt: dep.elevationFt,
        groundElevFt: dep.elevationFt,
        headingTrueDeg: r17.headingTrueDeg,
      },
      [
        {
          durationS: 10,
          gsKt: 0,
          altFt: dep.elevationFt,
          onGround: true,
          headingTrueDeg: r17.headingTrueDeg,
        },
        {
          to: destination(r17, r17.headingTrueDeg, 0.5),
          gsKt: 55,
          altFt: dep.elevationFt,
          onGround: true,
        },
        { to: destination(r17, r17.headingTrueDeg, 2), gsKt: 70, altFt: dep.elevationFt + 700 },
        { to: destination(r17, r17.headingTrueDeg, 14), gsKt: 90, altFt: 3000 },
        { to: fix('FOMAH'), gsKt: 100, altFt: 3000 },
        { to: fix('UCENU'), gsKt: 95, altFt: 3000 },
        { to: fix('SWANE'), gsKt: 85, altFt: 1800 },
        { to: fix('RW14'), gsKt: 75, altFt: des.elevationFt + 50 },
        {
          to: destination(fix('RW14'), r14.headingTrueDeg, 0.3),
          gsKt: 40,
          altFt: des.elevationFt,
          onGround: true,
        },
        {
          to: destination(
            destination(fix('RW14'), r14.headingTrueDeg, 0.3),
            r14.headingTrueDeg + 90,
            0.1,
          ),
          gsKt: 10,
          altFt: des.elevationFt,
          onGround: true,
        },
        { durationS: 5, gsKt: 0, altFt: des.elevationFt, onGround: true },
      ],
    );
    const engine = new FlightStateEngine();
    engine.setContext(ctx);
    const bus = new EventBus();
    const events = frames.flatMap((t) => bus.publish(engine.tick(t)));
    const phases = events.flatMap((e) =>
      e.type === 'phase.changed'
        ? [e.payload.to]
        : e.type === 'session.initialized'
          ? [e.payload.inferredPhase]
          : [],
    );
    expect(phases).toEqual([
      'lined_up',
      'takeoff_roll',
      'initial_climb',
      'departure',
      'enroute_climb',
      'cruise',
      'arrival',
      'approach_transition',
      'final_approach',
      'landing_rollout',
      'runway_exit',
      'taxi_to_parking',
    ]);
    expect(events.find((e) => e.type === 'airborne')?.payload).toEqual({
      airport: 'KDWH',
      runway: '17R',
    });
    expect(events.find((e) => e.type === 'faf.crossed')?.payload).toMatchObject({ ident: 'SWANE' });
    expect(events.find((e) => e.type === 'landed')?.payload).toEqual({
      airport: 'KGLS',
      runway: '14',
    });
  });
});
