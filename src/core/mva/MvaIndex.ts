import { z } from 'zod';
import { pointInPolygon, type BBox, type LatLon } from '../geo/geo';
import { MvaSectorSchema, sectorBox, type MvaSector } from './aixm';

// Imported MVA charts and lookups (D-008). The value at a point is the
// HIGHEST floor of every imported chart with a sector there (FUS3 vs FUS5
// applicability is not verified, so the conservative value is used). A point
// no chart covers has no MVA: callers must not vector there.

export const MvaChartSchema = z.object({
  schema: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{16}$/),
  /** "I90 FUS3" or the file name when the version does not follow the FAA pattern. */
  label: z.string().min(1).max(80),
  version: z.string().max(200).nullable(),
  facility: z.string().max(8).nullable(),
  chart: z.string().max(16).nullable(),
  sourceFile: z.string().max(4096),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  importedAtMs: z.number().int(),
  sectors: z.array(MvaSectorSchema).min(1),
});
export type MvaChart = z.infer<typeof MvaChartSchema>;

export interface MvaHit {
  floorFt: number;
  /** Every chart/sector containing the point, e.g. "I90 FUS5 S 3000". */
  sources: { chart: string; sector: string; floorFt: number }[];
}

interface Entry {
  chart: MvaChart;
  sector: MvaSector;
  box: BBox;
  /** Inside the sector, away from its edges (map label). */
  label: LatLon;
}

const inBox = (p: LatLon, b: BBox): boolean =>
  p.lat >= b.minLat && p.lat <= b.maxLat && p.lon >= b.minLon && p.lon <= b.maxLon;

export class MvaIndex {
  private readonly entries: Entry[];

  constructor(readonly charts: readonly MvaChart[]) {
    this.entries = charts.flatMap((chart) =>
      chart.sectors.map((sector) => {
        const box = sectorBox(sector);
        return { chart, sector, box, label: labelPoint(sector, box) };
      }),
    );
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** MVA at a point: highest floor over all charts covering it; null = no chart covers it. */
  at(p: LatLon): MvaHit | null {
    const sources: MvaHit['sources'] = [];
    for (const e of this.entries) {
      if (!inBox(p, e.box)) continue;
      if (!pointInPolygon(p, e.sector.exterior)) continue;
      if (e.sector.holes.some((h) => pointInPolygon(p, h))) continue;
      sources.push({ chart: e.chart.label, sector: e.sector.name, floorFt: e.sector.floorFt });
    }
    if (!sources.length) return null;
    return { floorFt: Math.max(...sources.map((s) => s.floorFt)), sources };
  }

  /**
   * Highest MVA along sampled points (e.g. a projected path). null when any
   * point is outside every chart: the whole path is then unusable for vectors.
   */
  along(
    points: readonly LatLon[],
  ): { floorFt: number; uncoveredAt: null } | { floorFt: null; uncoveredAt: LatLon } {
    let max = -Infinity;
    for (const p of points) {
      const h = this.at(p);
      if (!h) return { floorFt: null, uncoveredAt: p };
      max = Math.max(max, h.floorFt);
    }
    return { floorFt: Number.isFinite(max) ? max : 0, uncoveredAt: null };
  }

  /** Sectors whose bounding box meets `b` (map overlay). */
  sectorsInBox(b: BBox): { chart: string; sector: MvaSector; label: LatLon }[] {
    return this.entries
      .filter(
        (e) =>
          e.box.maxLat >= b.minLat &&
          e.box.minLat <= b.maxLat &&
          e.box.maxLon >= b.minLon &&
          e.box.minLon <= b.maxLon,
      )
      .map((e) => ({ chart: e.chart.label, sector: e.sector, label: e.label }));
  }
}

const inside = (p: LatLon, s: MvaSector): boolean =>
  pointInPolygon(p, s.exterior) && !s.holes.some((h) => pointInPolygon(p, h));

/**
 * A point inside the sector, roughly farthest from its boundary: the best of a
 * 16×16 grid over the bounding box, scored by distance (degrees, lon scaled by
 * cos lat) to a subsample of boundary vertices. Display only.
 */
export function labelPoint(s: MvaSector, box: BBox): LatLon {
  const verts = [s.exterior, ...s.holes].flat();
  const step = Math.max(1, Math.floor(verts.length / 400));
  const sample = verts.filter((_, k) => k % step === 0);
  const k = Math.cos(((box.minLat + box.maxLat) / 2) * (Math.PI / 180));
  let best: LatLon | null = null;
  let bestD = -1;
  const N = 16;
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      const p = {
        lat: box.minLat + ((i + 0.5) / N) * (box.maxLat - box.minLat),
        lon: box.minLon + ((j + 0.5) / N) * (box.maxLon - box.minLon),
      };
      if (!inside(p, s)) continue;
      let d = Infinity;
      for (const v of sample) d = Math.min(d, (v.lat - p.lat) ** 2 + ((v.lon - p.lon) * k) ** 2);
      if (d > bestD) ((bestD = d), (best = p));
    }
  return best ?? s.exterior[0]!;
}
