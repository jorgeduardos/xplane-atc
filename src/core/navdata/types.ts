// Navigation data model. Every record carries its source so tool results can
// cite it. Nothing here is ever filled from memory: unknown means null/absent.

export type NavSource =
  | 'xp:apt.dat'
  | 'xp:custom-apt.dat'
  | 'xp:earth_fix.dat'
  | 'xp:earth_nav.dat'
  | 'xp:earth_awy.dat'
  | 'xp:earth_aptmeta.dat'
  | 'xp:atc.dat'
  | 'xp:airspace.txt'
  | 'xp:cifp';

export interface Airport {
  icao: string; // X-Plane airport ident (may be a local code for small fields)
  name: string;
  elevationFt: number;
  lat: number;
  lon: number;
  /** From 1302 metadata when present. */
  icaoCode: string | null;
  faaCode: string | null;
  regionCode: string | null;
  transitionAltFt: number | null;
  type: 'land' | 'sea' | 'heliport';
  source: NavSource;
}

/**
 * ARINC airport metadata (earth_aptmeta.dat, same source/cycle as the GPS data).
 * Can differ from apt.dat (scenery). Prefer it for ATC: it matches the charts.
 */
export interface AirportNavMeta {
  region: string;
  lat: number;
  lon: number;
  elevationFt: number;
  /** null when the file says -1 (not published). */
  transitionAltFt: number | null;
  transitionLevelFl: number | null;
}

export interface RunwayEnd {
  /** Current designator: from CIFP (AIRAC) when it renamed the scenery runway, else apt.dat. */
  ident: string; // "17R"
  lat: number;
  lon: number;
  displacedThresholdM: number;
  /** True bearing from this end toward the opposite end. */
  headingTrueDeg: number;
  /** apt.dat designator when CIFP renamed this end (e.g. "16" for CIFP RW17 at KCLL). */
  sceneryIdent?: string;
}

export interface Runway {
  airport: string;
  widthM: number;
  surface: number;
  lengthM: number;
  ends: [RunwayEnd, RunwayEnd];
}

export type FrequencyKind =
  | 'atis' // 1050 (ATIS/AWOS/ASOS: see name)
  | 'unicom' // 1051 (UNICOM/CTAF)
  | 'delivery' // 1052
  | 'ground' // 1053
  | 'tower' // 1054
  | 'approach' // 1055
  | 'departure'; // 1056

export interface AirportFrequency {
  airport: string;
  kind: FrequencyKind;
  khz: number;
  name: string;
}

export interface Fix {
  ident: string;
  lat: number;
  lon: number;
  /** Terminal-area airport, or null for enroute fixes ("ENRT"). */
  terminal: string | null;
  region: string;
}

export type NavaidType = 'NDB' | 'VOR' | 'DME' | 'LOC' | 'ILS';

export interface Navaid {
  ident: string;
  type: NavaidType;
  lat: number;
  lon: number;
  elevationFt: number;
  /** kHz for all types (VOR 116.30 MHz → 116300). */
  khz: number;
  rangeNm: number;
  terminal: string | null;
  region: string;
  name: string;
  /** VOR slaved variation (east positive per X-Plane spec), localizer true bearing etc. Raw field. */
  aux: number;
  /** Runway for LOC/ILS. */
  runway: string | null;
}

export interface AirwaySegment {
  name: string;
  from: string;
  fromRegion: string;
  to: string;
  toRegion: string;
  /** N = both directions? X-Plane: N (no restriction), F (forward only), B (backward only). */
  direction: 'N' | 'F' | 'B';
  level: 'low' | 'high';
  baseFl: number;
  topFl: number;
}

export type FacilityRole = 'ctr' | 'tracon' | 'twr';

export interface AtcPolygon {
  floorFt: number;
  ceilingFt: number;
  ring: { lat: number; lon: number }[];
}

export interface AtcFacility {
  /** Stable id: FACILITY_ID + role + name (several facilities share an id). */
  id: string;
  name: string;
  facilityId: string;
  role: FacilityRole;
  airportIcao: string | null;
  airspaceClass: string | null;
  transitionAltFt: number | null;
  frequenciesKhz: number[];
  polygons: AtcPolygon[];
}

export interface Airspace {
  id: number;
  cls: string; // OpenAir AC (A, B, C, D, E, R, Q, P, CTR, ...)
  name: string;
  floor: AltitudeLimit;
  ceiling: AltitudeLimit;
  ring: { lat: number; lon: number }[];
}

export type AltitudeLimit =
  | { kind: 'sfc' }
  | { kind: 'msl'; ft: number }
  | { kind: 'agl'; ft: number }
  | { kind: 'fl'; fl: number }
  | { kind: 'unl' }
  | { kind: 'unknown'; raw: string };

export interface DatasetInfo {
  dataset: string;
  path: string;
  cycle: string | null;
  header: string | null;
  sizeBytes: number;
  mtimeMs: number;
  importedAt: number;
  rows: number;
  rejected: number;
}
