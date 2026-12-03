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
