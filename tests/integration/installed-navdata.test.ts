import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

// Opt-in: XPLANE_ROOT=/path/to/X-Plane\ 12 npm test
// Expected values = ATC_ENGINE.md §7 scenario table, which was read from the
// installed AIRAC 2406 default data (apt.dat, earth_fix.dat, CIFP/KGLS.dat,
// atc.dat, airspace.txt). If the user installs a different cycle these may
// legitimately change: update §7 from the data, never from memory.
const root = process.env['XPLANE_ROOT'];
const enabled = !!root && existsSync(join(root, 'Resources/default data/earth_fix.dat'));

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
});
