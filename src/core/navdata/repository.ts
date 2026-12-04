import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { bboxAround, distanceNm, pointInPolygon, type BBox, type LatLon } from '../geo/geo';
import { limitToFtMsl } from './parsers/openAir';
import {
  assembleProcedures,
  parseCifp,
  type CifpFile,
  type CifpRunway,
  type Procedure,
} from './parsers/cifp';
import type {
  Airport,
  AirportFrequency,
  AirportNavMeta,
  Airspace,
  AltitudeLimit,
  AtcFacility,
  AtcPolygon,
  FacilityRole,
  Fix,
  FrequencyKind,
  Navaid,
  NavaidType,
  Runway,
  RunwayEnd,
} from './types';

export interface AirportDetail extends Airport {
  /** ARINC metadata (GPS data source); null if the airport is not in earth_aptmeta.dat. */
  navMeta: AirportNavMeta | null;
  runways: Runway[];
  frequencies: AirportFrequency[];
}

export type Waypoint =
  | {
      kind: 'fix';
      ident: string;
      lat: number;
      lon: number;
      region: string;
      terminal: string | null;
    }
  | {
      kind: 'navaid';
      ident: string;
      lat: number;
      lon: number;
      region: string;
      navaidType: NavaidType;
      khz: number;
      name: string;
    }
  | { kind: 'airport'; ident: string; lat: number; lon: number; name: string; elevationFt: number };

export interface FacilityHit {
  facility: AtcFacility;
  polygon: AtcPolygon;
}

export interface DatasetRow {
  dataset: string;
  path: string;
  cycle: string | null;
  header: string | null;
  importedAt: number;
  rows: number;
  rejected: number;
}

interface AirportRow {
  id: number;
  icao: string;
  name: string;
  elevation_ft: number;
  lat: number;
  lon: number;
  icao_code: string | null;
  faa_code: string | null;
  region_code: string | null;
  transition_alt_ft: number | null;
  type: Airport['type'];
  source: Airport['source'];
}

const toAirport = (r: AirportRow): Airport => ({
  icao: r.icao,
  name: r.name,
  elevationFt: r.elevation_ft,
  lat: r.lat,
  lon: r.lon,
  icaoCode: r.icao_code,
  faaCode: r.faa_code,
  regionCode: r.region_code,
  transitionAltFt: r.transition_alt_ft,
  type: r.type,
  source: r.source,
});

/**
 * Read-only queries over the imported navdata plus lazily parsed CIFP
 * procedures. All results come from the user's installed simulator data.
 */
export class NavDataRepository {
  private readonly cifpCache = new Map<string, CifpFile | null>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly cifpDir: string,
  ) {}

  datasets(): DatasetRow[] {
    const rows = this.db
      .prepare(
        'SELECT dataset, path, cycle, header, imported_at, rows, rejected FROM datasets ORDER BY dataset',
      )
      .all() as {
      dataset: string;
      path: string;
      cycle: string | null;
      header: string | null;
      imported_at: number;
      rows: number;
      rejected: number;
    }[];
    return rows.map((r) => ({
      dataset: r.dataset,
      path: r.path,
      cycle: r.cycle,
      header: r.header,
      importedAt: r.imported_at,
      rows: r.rows,
      rejected: r.rejected,
    }));
  }

  /** AIRAC cycle of the navaid/fix data (what the in-sim GPS uses). */
  navCycle(): string | null {
    const r = this.db
      .prepare(
        "SELECT cycle FROM datasets WHERE dataset IN ('fixes','navaids') AND cycle IS NOT NULL LIMIT 1",
      )
      .get() as { cycle: string } | undefined;
    return r?.cycle ?? null;
  }

  isEmpty(): boolean {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM airports').get() as { n: number };
    return r.n === 0;
  }

  // ---- airports -------------------------------------------------------------

  /** Lookup by X-Plane ident, then ICAO code, then FAA code. */
  airport(ident: string): AirportDetail | null {
    const id = ident.trim().toUpperCase();
    const row =
      (this.db.prepare('SELECT * FROM airports WHERE icao = ?').get(id) as
        AirportRow | undefined) ??
      (this.db.prepare('SELECT * FROM airports WHERE icao_code = ? LIMIT 1').get(id) as
        AirportRow | undefined) ??
      (this.db.prepare('SELECT * FROM airports WHERE faa_code = ? LIMIT 1').get(id) as
        AirportRow | undefined);
    if (!row) return null;
    return {
      ...toAirport(row),
      navMeta: this.navMeta(row.icao_code ?? row.icao),
      runways: this.runways(row.icao),
      frequencies: this.frequencies(row.icao),
    };
  }

  navMeta(ident: string): AirportNavMeta | null {
    const r = this.db
      .prepare(
        'SELECT region, lat, lon, elevation_ft, transition_alt_ft, transition_level_fl FROM aptmeta WHERE ident = ?',
      )
      .get(ident) as
      | {
          region: string;
          lat: number;
          lon: number;
          elevation_ft: number;
          transition_alt_ft: number | null;
          transition_level_fl: number | null;
        }
      | undefined;
    if (!r) return null;
    return {
      region: r.region,
      lat: r.lat,
      lon: r.lon,
      elevationFt: r.elevation_ft,
      transitionAltFt: r.transition_alt_ft,
      transitionLevelFl: r.transition_level_fl,
    };
  }

  /**
   * Runways from apt.dat, named as the AIRAC data names them (D-027): X-Plane's
   * scenery can lag a renumbering (KCLL 16/34 in apt.dat is RW17/RW35 in CIFP,
   * same thresholds), and the pilot's GPS, charts and ATC use the CIFP names.
   */
  runways(icao: string): Runway[] {
    const raw = this.sceneryRunways(icao);
    const cifp = this.cifp(icao)?.runways ?? [];
    return cifp.length ? renameRunways(raw, cifp) : raw;
  }

  /** Runways exactly as apt.dat gives them. */
  sceneryRunways(icao: string): Runway[] {
    const rows = this.db.prepare('SELECT * FROM runways WHERE airport = ?').all(icao) as Record<
      string,
      number | string
    >[];
    return rows.map((r) => ({
      airport: icao,
      widthM: r['width_m'] as number,
      surface: r['surface'] as number,
      lengthM: r['length_m'] as number,
      ends: [
        {
          ident: r['e1_ident'] as string,
          lat: r['e1_lat'] as number,
          lon: r['e1_lon'] as number,
          displacedThresholdM: r['e1_disp_m'] as number,
          headingTrueDeg: r['e1_hdg'] as number,
        },
        {
          ident: r['e2_ident'] as string,
          lat: r['e2_lat'] as number,
          lon: r['e2_lon'] as number,
          displacedThresholdM: r['e2_disp_m'] as number,
          headingTrueDeg: r['e2_hdg'] as number,
        },
      ],
    }));
  }

  frequencies(icao: string): AirportFrequency[] {
    return (
      this.db
        .prepare(
          'SELECT airport, kind, khz, name FROM airport_freqs WHERE airport = ? ORDER BY kind, khz',
        )
        .all(icao) as {
        airport: string;
        kind: FrequencyKind;
        khz: number;
        name: string;
      }[]
    ).map((r) => ({ airport: r.airport, kind: r.kind, khz: r.khz, name: r.name }));
  }

  airportsNear(
    p: LatLon,
    radiusNm: number,
    limit = 20,
    types: Airport['type'][] = ['land'],
  ): (Airport & { distNm: number })[] {
    const b = bboxAround(p, radiusNm);
    const rows = this.db
      .prepare(
        `SELECT a.* FROM airports_rt r JOIN airports a ON a.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(b.maxLat, b.minLat, b.maxLon, b.minLon) as unknown as AirportRow[];
    return rows
      .filter((r) => types.includes(r.type))
      .map((r) => ({ ...toAirport(r), distNm: distanceNm(p, r) }))
      .filter((a) => a.distNm <= radiusNm)
      .sort((x, y) => x.distNm - y.distNm)
      .slice(0, limit);
  }

  // ---- fixes / navaids ---------------------------------------------------------

  // ---- bounding-box queries (map) ------------------------------------------
  // Boxes must not cross the antimeridian (minLon <= maxLon); callers split them.

  airportsInBox(b: BBox, limit: number, types: Airport['type'][] = ['land']): Airport[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM airports_rt r JOIN airports a ON a.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(b.maxLat, b.minLat, b.maxLon, b.minLon) as unknown as AirportRow[];
    // Prefer airports with ICAO codes (larger fields) when thinning.
    return rows
      .filter((r) => types.includes(r.type))
      .sort((x, y) => Number(y.icao_code !== null) - Number(x.icao_code !== null))
      .slice(0, limit)
      .map(toAirport);
  }

  fixesInBox(b: BBox, limit: number): Fix[] {
    return (
      this.db
        .prepare(
          `SELECT f.ident, f.lat, f.lon, f.terminal, f.region FROM fixes_rt r JOIN fixes f ON f.id = r.id
           WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ? LIMIT ?`,
        )
        .all(b.maxLat, b.minLat, b.maxLon, b.minLon, limit) as unknown as Fix[]
    ).map((r) => ({ ...r }));
  }

  navaidsInBox(b: BBox, limit: number, types: NavaidType[] = ['VOR', 'NDB']): Navaid[] {
    const rows = this.db
      .prepare(
        `SELECT n.* FROM navaids_rt r JOIN navaids n ON n.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(b.maxLat, b.minLat, b.maxLon, b.minLon) as Record<string, unknown>[];
    return rows
      .filter((r) => types.includes(r['type'] as NavaidType))
      .slice(0, limit)
      .map((r) => ({
        ident: r['ident'] as string,
        type: r['type'] as NavaidType,
        lat: r['lat'] as number,
        lon: r['lon'] as number,
        elevationFt: r['elevation_ft'] as number,
        khz: r['khz'] as number,
        rangeNm: r['range_nm'] as number,
        terminal: (r['terminal'] as string | null) ?? null,
        region: r['region'] as string,
        name: r['name'] as string,
        aux: r['aux'] as number,
        runway: (r['runway'] as string | null) ?? null,
      }));
  }

  airspacesInBox(b: BBox, classes: string[], limit: number): Airspace[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM airspaces_rt r JOIN airspaces a ON a.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(b.maxLat, b.minLat, b.maxLon, b.minLon) as {
      id: number;
      cls: string;
      name: string;
      floor_json: string;
      ceiling_json: string;
      ring_json: string;
    }[];
    return rows
      .filter((r) => classes.includes(r.cls))
      .slice(0, limit)
      .map((r) => ({
        id: r.id,
        cls: r.cls,
        name: r.name,
        floor: JSON.parse(r.floor_json) as AltitudeLimit,
        ceiling: JSON.parse(r.ceiling_json) as AltitudeLimit,
        ring: JSON.parse(r.ring_json) as LatLon[],
      }));
  }

  fixes(ident: string): Fix[] {
    return (
      this.db
        .prepare('SELECT ident, lat, lon, terminal, region FROM fixes WHERE ident = ?')
        .all(ident.toUpperCase()) as {
        ident: string;
        lat: number;
        lon: number;
        terminal: string | null;
        region: string;
      }[]
    ).map((r) => ({ ...r }));
  }

  navaids(ident: string, types?: NavaidType[]): Navaid[] {
    const rows = this.db
      .prepare('SELECT * FROM navaids WHERE ident = ?')
      .all(ident.toUpperCase()) as Record<string, unknown>[];
    return rows
      .map((r) => ({
        ident: r['ident'] as string,
        type: r['type'] as NavaidType,
        lat: r['lat'] as number,
        lon: r['lon'] as number,
        elevationFt: r['elevation_ft'] as number,
        khz: r['khz'] as number,
        rangeNm: r['range_nm'] as number,
        terminal: (r['terminal'] as string | null) ?? null,
        region: r['region'] as string,
        name: r['name'] as string,
        aux: r['aux'] as number,
        runway: (r['runway'] as string | null) ?? null,
      }))
      .filter((n) => !types || types.includes(n.type));
  }

  /**
   * Resolve a route/waypoint identifier to candidate positions, nearest to
   * `near` first. Identifiers are not globally unique, so callers must pass a
   * reference point (previous waypoint, aircraft position).
   */
  resolveWaypoint(
    ident: string,
    near: LatLon,
    opts: { terminal?: string; maxNm?: number } = {},
  ): Waypoint[] {
    const id = ident.trim().toUpperCase();
    const out: Waypoint[] = [];
    for (const f of this.fixes(id)) {
      if (opts.terminal !== undefined && f.terminal !== null && f.terminal !== opts.terminal)
        continue;
      out.push({
        kind: 'fix',
        ident: f.ident,
        lat: f.lat,
        lon: f.lon,
        region: f.region,
        terminal: f.terminal,
      });
    }
    for (const n of this.navaids(id, ['VOR', 'NDB', 'DME'])) {
      if (out.some((w) => w.kind === 'navaid' && distanceNm(w, n) < 1)) continue; // VOR + co-located DME
      out.push({
        kind: 'navaid',
        ident: n.ident,
        lat: n.lat,
        lon: n.lon,
        region: n.region,
        navaidType: n.type,
        khz: n.khz,
        name: n.name,
      });
    }
    const apt = this.airport(id);
    if (apt)
      out.push({
        kind: 'airport',
        ident: apt.icao,
        lat: apt.lat,
        lon: apt.lon,
        name: apt.name,
        elevationFt: apt.elevationFt,
      });
    const max = opts.maxNm ?? Infinity;
    return out
      .map((w) => ({ w, d: distanceNm(near, w) }))
      .filter((x) => x.d <= max)
      .sort((a, b) => a.d - b.d)
      .map((x) => x.w);
  }

  airwaySegments(name: string): {
    from: string;
    fromRegion: string;
    to: string;
    toRegion: string;
    direction: string;
    baseFl: number;
    topFl: number;
    level: string;
  }[] {
    return (
      this.db.prepare('SELECT * FROM airways WHERE name = ?').all(name.toUpperCase()) as Record<
        string,
        unknown
      >[]
    ).map((r) => ({
      from: r['from_ident'] as string,
      fromRegion: r['from_region'] as string,
      to: r['to_ident'] as string,
      toRegion: r['to_region'] as string,
      direction: r['direction'] as string,
      baseFl: r['base_fl'] as number,
      topFl: r['top_fl'] as number,
      level: r['level'] as string,
    }));
  }

  // ---- ATC facilities ------------------------------------------------------

  private facilityById(id: string): AtcFacility | null {
    const r = this.db.prepare('SELECT * FROM atc_facilities WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!r) return null;
    const polys = (
      this.db
        .prepare('SELECT floor_ft, ceiling_ft, ring_json FROM atc_polygons WHERE facility = ?')
        .all(id) as {
        floor_ft: number;
        ceiling_ft: number;
        ring_json: string;
      }[]
    ).map((p) => ({
      floorFt: p.floor_ft,
      ceilingFt: p.ceiling_ft,
      ring: JSON.parse(p.ring_json) as LatLon[],
    }));
    return {
      id,
      name: r['name'] as string,
      facilityId: r['facility_id'] as string,
      role: r['role'] as FacilityRole,
      airportIcao: (r['airport'] as string | null) ?? null,
      airspaceClass: (r['airspace_class'] as string | null) ?? null,
      transitionAltFt: (r['transition_alt_ft'] as number | null) ?? null,
      frequenciesKhz: JSON.parse(r['freqs_json'] as string) as number[],
      polygons: polys,
    };
  }

  /**
   * Facilities whose airspace polygon contains the point at the altitude,
   * smallest polygon first (most specific owner).
   */
  facilitiesAt(p: LatLon, altFtMsl: number): FacilityHit[] {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.facility, g.floor_ft, g.ceiling_ft, g.ring_json, (r.max_lat - r.min_lat) * (r.max_lon - r.min_lon) AS area
         FROM atc_polygons_rt r JOIN atc_polygons g ON g.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(p.lat, p.lat, p.lon, p.lon) as {
      facility: string;
      floor_ft: number;
      ceiling_ft: number;
      ring_json: string;
      area: number;
    }[];
    const hits: (FacilityHit & { area: number })[] = [];
    for (const r of rows) {
      if (altFtMsl < r.floor_ft || altFtMsl > r.ceiling_ft) continue;
      const ring = JSON.parse(r.ring_json) as LatLon[];
      if (!pointInPolygon(p, ring)) continue;
      const facility = this.facilityById(r.facility);
      if (facility)
        hits.push({
          facility,
          polygon: { floorFt: r.floor_ft, ceilingFt: r.ceiling_ft, ring },
          area: r.area,
        });
    }
    return hits
      .sort((a, b) => a.area - b.area)
      .map(({ facility, polygon }) => ({ facility, polygon }));
  }

  /** Facilities using a frequency, nearest first (distance to their nearest polygon vertex or airport). */
  facilitiesByFrequency(
    khz: number,
    near: LatLon,
    maxNm = 250,
  ): { facility: AtcFacility; distNm: number }[] {
    const ids = (
      this.db.prepare('SELECT DISTINCT facility FROM atc_freqs WHERE khz = ?').all(khz) as {
        facility: string;
      }[]
    ).map((r) => r.facility);
    const out: { facility: AtcFacility; distNm: number }[] = [];
    for (const id of ids) {
      const f = this.facilityById(id);
      if (!f) continue;
      const inside = f.polygons.some((p) => pointInPolygon(near, p.ring));
      const d = inside
        ? 0
        : Math.min(...f.polygons.flatMap((p) => p.ring.map((v) => distanceNm(near, v))), Infinity);
      if (d <= maxNm) out.push({ facility: f, distNm: d });
    }
    return out.sort((a, b) => a.distNm - b.distNm);
  }

  /** Airport frequencies (apt.dat) matching a frequency near a point. */
  airportFrequenciesByKhz(
    khz: number,
    near: LatLon,
    maxNm = 40,
  ): (AirportFrequency & { distNm: number })[] {
    const rows = this.db
      .prepare(
        'SELECT f.airport, f.kind, f.khz, f.name, a.lat, a.lon FROM airport_freqs f JOIN airports a ON a.icao = f.airport WHERE f.khz = ?',
      )
      .all(khz) as unknown as (AirportFrequency & { lat: number; lon: number })[];
    return rows
      .map((r) => ({
        airport: r.airport,
        kind: r.kind,
        khz: r.khz,
        name: r.name,
        distNm: distanceNm(near, r),
      }))
      .filter((r) => r.distNm <= maxNm)
      .sort((a, b) => a.distNm - b.distNm);
  }

  // ---- airspace -------------------------------------------------------------

  /** Airspaces containing the point at the altitude. AGL limits use `groundFt` when known. */
  airspacesAt(p: LatLon, altFtMsl: number, groundFt: number | null = null): Airspace[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM airspaces_rt r JOIN airspaces a ON a.id = r.id
         WHERE r.min_lat <= ? AND r.max_lat >= ? AND r.min_lon <= ? AND r.max_lon >= ?`,
      )
      .all(p.lat, p.lat, p.lon, p.lon) as {
      id: number;
      cls: string;
      name: string;
      floor_json: string;
      ceiling_json: string;
      ring_json: string;
    }[];
    const out: Airspace[] = [];
    for (const r of rows) {
      const floor = JSON.parse(r.floor_json) as AltitudeLimit;
      const ceiling = JSON.parse(r.ceiling_json) as AltitudeLimit;
      const lo = limitToFtMsl(floor, groundFt);
      const hi = limitToFtMsl(ceiling, groundFt);
      if (lo === null || hi === null || altFtMsl < lo || altFtMsl > hi) continue;
      const ring = JSON.parse(r.ring_json) as LatLon[];
      if (pointInPolygon(p, ring))
        out.push({ id: r.id, cls: r.cls, name: r.name, floor, ceiling, ring });
    }
    return out;
  }

  // ---- procedures (CIFP, lazy) ----------------------------------------------

  cifp(icao: string): CifpFile | null {
    const id = icao.toUpperCase();
    if (!/^[A-Z0-9]{3,4}$/.test(id)) return null; // also guards path traversal
    if (this.cifpCache.has(id)) return this.cifpCache.get(id) ?? null;
    const path = join(this.cifpDir, `${id}.dat`);
    const parsed = existsSync(path) ? parseCifp(id, readFileSync(path, 'utf8')) : null;
    this.cifpCache.set(id, parsed);
    return parsed;
  }

  procedures(icao: string): Procedure[] {
    const f = this.cifp(icao);
    return f ? assembleProcedures(f) : [];
  }

  approaches(icao: string): Procedure[] {
    return this.procedures(icao).filter((p) => p.kind === 'APPCH');
  }

  procedure(icao: string, kind: Procedure['kind'], ident: string): Procedure | null {
    return (
      this.procedures(icao).find((p) => p.kind === kind && p.ident === ident.toUpperCase()) ?? null
    );
  }
}

/** A CIFP threshold within this distance of an apt.dat end is the same runway end. */
const SAME_THRESHOLD_NM = 0.1;
/** Renumbering after magnetic variation drift: the number moves by 1, rarely 2. */
const MAX_RENUMBER = 2;

const RWY_RE = /^(\d{1,2})([LRC]?)$/;
const SWAP: Record<string, string> = { L: 'R', R: 'L', C: 'C', '': '' };

const parseRwy = (id: string): { n: number; s: string } | null => {
  const m = RWY_RE.exec(id);
  return m ? { n: Number(m[1]), s: m[2] ?? '' } : null;
};
const numDiff = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 36;
  return Math.min(d, 36 - d);
};
const fmt = (n: number, s: string): string => `${String(((n + 35) % 36) + 1).padStart(2, '0')}${s}`;

/** CIFP runway at this end's threshold with the same suffix and a number 1-2 away, or null. */
function cifpMatch(
  e: RunwayEnd,
  cifp: readonly CifpRunway[],
  taken: ReadonlySet<string>,
): { n: number; s: string } | null {
  const a = parseRwy(e.ident);
  if (!a) return null;
  for (const c of cifp) {
    const b = parseRwy(c.ident.trim().replace(/^RW/, ''));
    // A name apt.dat already uses at this airport belongs to that runway.
    if (!b || b.s !== a.s || taken.has(fmt(b.n, b.s))) continue;
    const d = numDiff(a.n, b.n);
    if (d < 1 || d > MAX_RENUMBER || distanceNm(e, c) > SAME_THRESHOLD_NM) continue;
    return b;
  }
  return null;
}

/**
 * Names apt.dat runway ends as CIFP does when the scenery lags a renumbering.
 * Rules: a CIFP threshold within 0.1 nm, same L/R/C, number 1-2 away; both
 * ends stay reciprocal (an end without its own CIFP record takes the
 * reciprocal of the other); an airport whose result would repeat a name keeps
 * every apt.dat name. Formatting alone ("1" vs "01") is not a rename.
 */
export function renameRunways(raw: Runway[], cifp: readonly CifpRunway[]): Runway[] {
  const taken = new Set(
    raw.flatMap((r) => r.ends.map((e) => parseRwy(e.ident)).map((p) => (p ? fmt(p.n, p.s) : ''))),
  );
  const out = raw.map((r) => {
    const [a, b] = r.ends;
    const pa = parseRwy(a.ident);
    const pb = parseRwy(b.ident);
    const ma = cifpMatch(a, cifp, taken);
    const mb = cifpMatch(b, cifp, taken);
    if (!pa || !pb || (!ma && !mb)) return r;
    const na = ma ?? { n: mb!.n + 18, s: SWAP[mb!.s] ?? '' };
    const nb = mb ?? { n: ma!.n + 18, s: SWAP[ma!.s] ?? '' };
    // Both ends must move together and stay reciprocal.
    if (numDiff(na.n + 18, nb.n) !== 0 || na.s !== (SWAP[nb.s] ?? '')) return r;
    if (numDiff(pa.n, na.n) > MAX_RENUMBER || numDiff(pb.n, nb.n) > MAX_RENUMBER) return r;
    const end = (e: RunwayEnd, p: { n: number; s: string }): RunwayEnd => {
      const id = fmt(p.n, p.s);
      return { ...e, ident: id, sceneryIdent: e.ident };
    };
    return { ...r, ends: [end(a, na), end(b, nb)] as [RunwayEnd, RunwayEnd] };
  });
  const names = out.flatMap((r) =>
    r.ends.map((e) => parseRwy(e.ident)).map((p) => (p ? fmt(p.n, p.s) : '')),
  );
  return new Set(names).size === names.length ? out : raw;
}
