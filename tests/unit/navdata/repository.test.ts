import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';

// Full pipeline on synthetic data (fixtures/navdata-synthetic).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let repo: NavDataRepository;
let db: ReturnType<typeof openNavDb>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  const res = await importNavData(db, paths);
  expect(res.every((r) => r.imported)).toBe(true);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('NavDataRepository (synthetic)', () => {
  it('records datasets with cycle and no bogus rejections', () => {
    const ds = Object.fromEntries(repo.datasets().map((d) => [d.dataset, d]));
    expect(repo.navCycle()).toBe('9999');
    expect(ds['navaids']).toMatchObject({ rows: 4, rejected: 0 });
    expect(ds['fixes']).toMatchObject({ rows: 3, rejected: 1 });
    expect(ds['airways']?.rows).toBe(2);
    expect(ds['aptmeta']).toMatchObject({ rows: 2, rejected: 1, cycle: '9999' });
  });

  it('skips unchanged datasets on re-import', async () => {
    const res = await importNavData(db, resolveNavDataPaths(XP));
    expect(res.some((r) => r.imported)).toBe(false);
  });

  it('airport detail', () => {
    const a = repo.airport('zzaa')!;
    expect(a.runways[0]!.ends[0].ident).toBe('09');
    expect(a.frequencies.find((f) => f.kind === 'tower')?.khz).toBe(118000);
    expect(repo.airport('NOPE')).toBeNull();
    // apt.dat (scenery) and aptmeta (ARINC) are both kept, never merged.
    expect(a.elevationFt).toBe(100);
    expect(a.navMeta).toEqual({
      region: 'ZZ',
      lat: -30,
      lon: -20,
      elevationFt: 105,
      transitionAltFt: 9000,
      transitionLevelFl: 100,
    });
    expect(repo.airport('ZZBB')!.navMeta).toMatchObject({
      transitionAltFt: null,
      transitionLevelFl: null,
    });
  });

  it('nearest airports', () => {
    const near = repo.airportsNear({ lat: -30, lon: -20 }, 50);
    expect(near.map((a) => a.icao)).toEqual(['ZZAA', 'ZZBB']);
    expect(near[0]!.distNm).toBeCloseTo(0, 3);
  });

  it('resolves duplicate idents nearest-first and dedupes VOR/DME', () => {
    const w = repo.resolveWaypoint('ZZFIX', { lat: -31.4, lon: -21.4 });
    expect(w).toHaveLength(2);
    expect(w[0]!.lat).toBe(-31.5);
    expect(repo.resolveWaypoint('ZZV', { lat: -30, lon: -20 })).toHaveLength(1);
    expect(repo.resolveWaypoint('ZZFIX', { lat: -30, lon: -20 }, { maxNm: 20 })).toHaveLength(1);
  });

  it('facilities by position/altitude, most specific first', () => {
    const at = repo.facilitiesAt({ lat: -30, lon: -20 }, 1500).map((h) => h.facility.name);
    expect(at).toEqual(['SYNTH TWR', 'SYNTH APP']);
    expect(repo.facilitiesAt({ lat: -30, lon: -20 }, 5000).map((h) => h.facility.name)).toEqual([
      'SYNTH APP',
    ]);
    expect(repo.facilitiesAt({ lat: 10, lon: 10 }, 1000)).toEqual([]);
  });

  it('facilities and airport freqs by frequency', () => {
    expect(repo.facilitiesByFrequency(126675, { lat: -30, lon: -20 })[0]?.facility.name).toBe(
      'SYNTH TWR',
    );
    expect(repo.airportFrequenciesByKhz(125000, { lat: -30, lon: -20 })[0]).toMatchObject({
      airport: 'ZZAA',
      kind: 'approach',
    });
  });

  it('airspace containment with altitude limits', () => {
    expect(repo.airspacesAt({ lat: -30, lon: -20 }, 2000, 100).map((a) => a.name)).toEqual([
      'ZZAA SYNTHETIC D',
    ]);
    expect(repo.airspacesAt({ lat: -30, lon: -20 }, 3000, 100)).toEqual([]);
  });

  it('lazy CIFP, guarded against path traversal', () => {
    expect(repo.approaches('ZZAA').map((p) => p.name)).toEqual(['RNAV (GPS) RWY 09']);
    expect(repo.procedure('ZZAA', 'APPCH', 'r09')?.ident).toBe('R09');
    expect(repo.procedures('../../etc')).toEqual([]);
    expect(repo.procedures('ZZZZ')).toEqual([]);
  });
});
