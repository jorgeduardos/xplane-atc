import type { BBox, LatLon } from '../geo/geo';
import type { FlightContext } from '../flightstate/context';
import { runwayGeom } from '../flightstate/context';
import type { MvaIndex } from '../mva/MvaIndex';
import type { NavDataRepository } from '../navdata/repository';
import type {
  Feature,
  FeatureCollection,
  MapNavFeatures,
  MapPlanFeatures,
  Position,
} from '../../shared/geojson';

// Map layers built from installed navdata only. Thinned by zoom so a
// request stays small; nothing is drawn that isn't in the data.

const pos = (p: LatLon): Position => [p.lon, p.lat];
const fc = (features: Feature[]): FeatureCollection => ({ type: 'FeatureCollection', features });
const ring = (pts: LatLon[]): Position[] => {
  const r = pts.map(pos);
  const first = r[0];
  if (first) r.push(first);
  return r;
};

export const MAP_LIMITS = {
  airspaceMinZoom: 6,
  airportMinZoom: 6,
  navaidMinZoom: 7,
  fixMinZoom: 10,
  runwayMinZoom: 10,
  airspaces: 400,
  airports: 200,
  navaids: 200,
  fixes: 400,
  runwayAirports: 40,
};

const AIRSPACE_CLASSES = ['B', 'C', 'D'];

export function mapNavFeatures(
  repo: NavDataRepository,
  b: BBox,
  zoom: number,
  mva: MvaIndex | null = null,
): MapNavFeatures {
  const L = MAP_LIMITS;
  let truncated = false;
  const lim = <T>(rows: T[], n: number): T[] => {
    if (rows.length >= n) truncated = true;
    return rows;
  };

  const airspaces =
    zoom >= L.airspaceMinZoom
      ? lim(repo.airspacesInBox(b, AIRSPACE_CLASSES, L.airspaces), L.airspaces).map(
          (a): Feature => ({
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: [ring(a.ring)] },
            properties: { cls: a.cls, name: a.name },
          }),
        )
      : [];

  // At low zoom only airports with an ICAO code (thinning prefers them).
  const airportRows =
    zoom >= L.airportMinZoom
      ? lim(repo.airportsInBox(b, L.airports), L.airports).filter(
          (a) => zoom >= 9 || a.icaoCode !== null,
        )
      : [];
  const airports = airportRows.map((a): Feature => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: pos(a) },
    properties: { icao: a.icao, name: a.name, major: a.icaoCode !== null },
  }));

  const runways: Feature[] = [];
  if (zoom >= L.runwayMinZoom) {
    for (const a of airportRows.slice(0, L.runwayAirports)) {
      const d = repo.airport(a.icao);
      for (const r of d?.runways ?? []) {
        const g = runwayGeom(a.icao, r, 0);
        runways.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring(g.polygon)] },
          properties: { airport: a.icao, name: g.name },
        });
      }
    }
  }

  const navaids =
    zoom >= L.navaidMinZoom
      ? lim(repo.navaidsInBox(b, L.navaids), L.navaids).map((n): Feature => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: pos(n) },
          properties: { ident: n.ident, type: n.type, khz: n.khz, name: n.name },
        }))
      : [];

  const fixes =
    zoom >= L.fixMinZoom
      ? lim(repo.fixesInBox(b, L.fixes), L.fixes).map((f): Feature => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: pos(f) },
          properties: { ident: f.ident, terminal: f.terminal },
        }))
      : [];

  return {
    airspaces: fc(airspaces),
    airports: fc(airports),
    runways: fc(runways),
    navaids: fc(navaids),
    fixes: fc(fixes),
    mva: fc(
      zoom >= 6 && mva
        ? mva.sectorsInBox(b).map(({ chart, sector, label }): Feature => ({
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [ring(sector.exterior), ...sector.holes.map((h) => ring(h))],
            },
            properties: {
              chart,
              sector: sector.name,
              floorFt: sector.floorFt,
              label: String(Math.round(sector.floorFt / 100)),
              labelLat: label.lat,
              labelLon: label.lon,
            },
          }))
        : [],
    ),
    truncated,
  };
}

/** Filed route and the selected approach, from the flight-state context. */
export function mapPlanFeatures(ctx: FlightContext): MapPlanFeatures {
  const wps = ctx.plan?.waypoints ?? [];
  const fixes = ctx.approach?.fixes ?? [];
  const route: Feature[] =
    wps.length >= 2
      ? [
          {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: wps.map(pos) },
            properties: { kind: 'route' },
          },
        ]
      : [];
  const approach: Feature[] =
    fixes.length >= 2
      ? [
          {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: fixes.map(pos) },
            properties: { kind: 'approach' },
          },
        ]
      : [];
  return {
    route: fc(route),
    approach: fc(approach),
    // One label per fix: a route waypoint that is also an approach fix carries its role.
    points: [
      ...wps
        .filter((w) => w.kind !== 'airport')
        .map((w) => ({
          ident: w.ident,
          lat: w.lat,
          lon: w.lon,
          kind: 'route' as const,
          role: fixes.find((f) => f.ident === w.ident)?.role ?? null,
        })),
      ...fixes
        .filter((f) => !wps.some((w) => w.ident === f.ident))
        .map((f) => ({
          ident: f.ident,
          lat: f.lat,
          lon: f.lon,
          kind: 'approach' as const,
          role: f.role,
        })),
    ],
  };
}
