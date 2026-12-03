import { DatabaseSync } from 'node:sqlite';

export const NAVDATA_SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS datasets (
  dataset TEXT PRIMARY KEY, path TEXT NOT NULL, cycle TEXT, header TEXT,
  fingerprint TEXT NOT NULL, imported_at INTEGER NOT NULL, rows INTEGER NOT NULL, rejected INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS airports (
  id INTEGER PRIMARY KEY, icao TEXT NOT NULL UNIQUE, name TEXT NOT NULL, elevation_ft REAL NOT NULL,
  lat REAL NOT NULL, lon REAL NOT NULL, icao_code TEXT, faa_code TEXT, region_code TEXT,
  transition_alt_ft REAL, type TEXT NOT NULL, source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS airports_icao_code ON airports(icao_code);
CREATE INDEX IF NOT EXISTS airports_faa_code ON airports(faa_code);
CREATE VIRTUAL TABLE IF NOT EXISTS airports_rt USING rtree(id, min_lat, max_lat, min_lon, max_lon);
CREATE TABLE IF NOT EXISTS aptmeta (
  ident TEXT PRIMARY KEY, region TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, elevation_ft REAL NOT NULL,
  transition_alt_ft REAL, transition_level_fl INTEGER
);
CREATE TABLE IF NOT EXISTS runways (
  airport TEXT NOT NULL, width_m REAL, surface INTEGER, length_m REAL,
  e1_ident TEXT, e1_lat REAL, e1_lon REAL, e1_disp_m REAL, e1_hdg REAL,
  e2_ident TEXT, e2_lat REAL, e2_lon REAL, e2_disp_m REAL, e2_hdg REAL
);
CREATE INDEX IF NOT EXISTS runways_airport ON runways(airport);
CREATE TABLE IF NOT EXISTS airport_freqs (airport TEXT NOT NULL, kind TEXT NOT NULL, khz INTEGER NOT NULL, name TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS airport_freqs_airport ON airport_freqs(airport);
CREATE INDEX IF NOT EXISTS airport_freqs_khz ON airport_freqs(khz);
CREATE TABLE IF NOT EXISTS fixes (id INTEGER PRIMARY KEY, ident TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, terminal TEXT, region TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS fixes_ident ON fixes(ident);
CREATE VIRTUAL TABLE IF NOT EXISTS fixes_rt USING rtree(id, min_lat, max_lat, min_lon, max_lon);
CREATE TABLE IF NOT EXISTS navaids (
  id INTEGER PRIMARY KEY, ident TEXT NOT NULL, type TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
  elevation_ft REAL, khz INTEGER, range_nm REAL, terminal TEXT, region TEXT, name TEXT, aux REAL, runway TEXT
);
CREATE INDEX IF NOT EXISTS navaids_ident ON navaids(ident);
CREATE VIRTUAL TABLE IF NOT EXISTS navaids_rt USING rtree(id, min_lat, max_lat, min_lon, max_lon);
CREATE TABLE IF NOT EXISTS airways (
  name TEXT NOT NULL, from_ident TEXT NOT NULL, from_region TEXT NOT NULL, to_ident TEXT NOT NULL, to_region TEXT NOT NULL,
  direction TEXT NOT NULL, level TEXT NOT NULL, base_fl INTEGER, top_fl INTEGER
);
CREATE INDEX IF NOT EXISTS airways_name ON airways(name);
CREATE TABLE IF NOT EXISTS atc_facilities (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, facility_id TEXT NOT NULL, role TEXT NOT NULL,
  airport TEXT, airspace_class TEXT, transition_alt_ft REAL, freqs_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS atc_freqs (facility TEXT NOT NULL, khz INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS atc_freqs_khz ON atc_freqs(khz);
CREATE TABLE IF NOT EXISTS atc_polygons (id INTEGER PRIMARY KEY, facility TEXT NOT NULL, floor_ft REAL, ceiling_ft REAL, ring_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS atc_polygons_facility ON atc_polygons(facility);
CREATE VIRTUAL TABLE IF NOT EXISTS atc_polygons_rt USING rtree(id, min_lat, max_lat, min_lon, max_lon);
CREATE TABLE IF NOT EXISTS airspaces (id INTEGER PRIMARY KEY, cls TEXT NOT NULL, name TEXT NOT NULL, floor_json TEXT NOT NULL, ceiling_json TEXT NOT NULL, ring_json TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS airspaces_rt USING rtree(id, min_lat, max_lat, min_lon, max_lon);
`;

export function openNavDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
  const row = (() => {
    try {
      return db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
        { value: string } | undefined;
    } catch {
      return undefined;
    }
  })();
  if (row && Number(row.value) !== NAVDATA_SCHEMA_VERSION) {
    // Derived cache: drop and rebuild on schema change.
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[];
    for (const t of tables) {
      try {
        db.exec(`DROP TABLE IF EXISTS "${t.name}"`);
      } catch {
        /* rtree shadow tables go with their parent */
      }
    }
  }
  db.exec(SCHEMA);
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
    String(NAVDATA_SCHEMA_VERSION),
  );
  return db;
}

/** Run `fn` inside a transaction. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
