import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mapNavFeatures, mapPlanFeatures } from '../../../src/core/map/features';
import { openNavDb } from '../../../src/core/navdata/db';
import { importNavData } from '../../../src/core/navdata/importer';
import { resolveNavDataPaths } from '../../../src/core/navdata/paths';
import { NavDataRepository } from '../../../src/core/navdata/repository';
import { CONTEXT } from '../flightstate/synthetic-world';

// Synthetic navdata only (fixtures/navdata-synthetic).
const XP = join(__dirname, '../../../fixtures/navdata-synthetic/xp');
let dir: string;
let db: ReturnType<typeof openNavDb>;
let repo: NavDataRepository;
const BOX = { minLat: -32, maxLat: -29, minLon: -22, maxLon: -19 };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navdb-map-'));
  const paths = resolveNavDataPaths(XP);
  db = openNavDb(join(dir, 'nav.db'));
  await importNavData(db, paths);
  repo = new NavDataRepository(db, paths.cifpDir);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('mapNavFeatures', () => {
  it('returns all layers at high zoom', () => {
    const f = mapNavFeatures(repo, BOX, 11);
    expect(f.airports.features.map((a) => a.properties['icao']).sort()).toEqual(['ZZAA', 'ZZBB']);
    expect(f.runways.features.length).toBe(2);
    const rw = f.runways.features[0]!.geometry;
    expect(rw.type).toBe('Polygon');
    if (rw.type === 'Polygon') expect(rw.coordinates[0]![0]).toEqual(rw.coordinates[0]![4]); // closed ring
    expect(f.navaids.features.map((n) => n.properties['ident']).sort()).toEqual(['ZZN', 'ZZV']);
    expect(f.fixes.features.length).toBe(6);
    expect(f.airspaces.features.map((a) => a.properties['name'])).toEqual(['ZZAA SYNTHETIC D']);
    expect(f.truncated).toBe(false);
  });

  it('thins by zoom', () => {
    const f = mapNavFeatures(repo, BOX, 7);
    expect(f.fixes.features).toEqual([]);
    expect(f.runways.features).toEqual([]);
    // only airports with an ICAO code below zoom 9
    expect(f.airports.features.map((a) => a.properties['icao'])).toEqual(['ZZAA']);
    expect(mapNavFeatures(repo, BOX, 4).airspaces.features).toEqual([]);
  });

  it('respects the box', () => {
    const f = mapNavFeatures(repo, { minLat: 10, maxLat: 11, minLon: 10, maxLon: 11 }, 12);
    expect(f.airports.features.length + f.fixes.features.length + f.navaids.features.length).toBe(
      0,
    );
  });
});

describe('mapPlanFeatures', () => {
  it('draws route and approach, one label per fix', () => {
    const p = mapPlanFeatures(CONTEXT);
    const line = p.route.features[0]!.geometry;
    expect(line.type === 'LineString' && line.coordinates).toEqual([
      [-20, -30],
      [-20.5, -30],
      [-21.21, -30],
    ]);
    expect(p.approach.features).toHaveLength(1);
    expect(p.points.map((x) => `${x.ident}:${x.kind}:${x.role}`)).toEqual([
      'QQMID:route:null',
      'QQIAF:approach:IAF',
      'QQIF:approach:IF',
      'QQFAF:approach:FAF',
      'RW27:approach:MAP',
    ]);
  });

  it('is empty without a plan', () => {
    const p = mapPlanFeatures({ ...CONTEXT, plan: null, approach: null });
    expect(p.route.features).toEqual([]);
    expect(p.points).toEqual([]);
  });
});
