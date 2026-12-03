// Zod-free IPC contract: safe to import from the sandboxed preload
// (which can only require 'electron'). Schemas live in ./ipc.ts.
import type { NormalizedTelemetry } from './telemetry';
import type { FlightPlan } from '../core/flightplan/types';
import type { FlightPlanRequest } from '../core/flightplan/build';
import type { AnyFlightEvent, FlightPhase } from '../core/events/types';
import type { MapNavFeatures, MapPlanFeatures } from './geojson';

export type { MapNavFeatures, MapPlanFeatures };

export type { FlightPlan, FlightPlanRequest, AnyFlightEvent, FlightPhase };

export type SimSource = 'xplane-web' | 'mock' | 'replay';

export interface SimSettings {
  source: SimSource;
  host: string;
  port: number;
  staleAfterMs: number;
  replayPath: string | null;
  replaySpeed: number;
  mockSpeed: number;
  /** X-Plane 12 install folder (navdata source). null = auto-detect. */
  xplaneRoot: string | null;
}

export type SimStateView =
  | { kind: 'disconnected'; reason?: string; retryInMs?: number }
  | { kind: 'connecting' }
  | { kind: 'connected-no-flight'; simVersion: string | null }
  | { kind: 'resolving' }
  | { kind: 'streaming'; simVersion: string | null; apiVersion: string };

export interface SimStatus {
  source: SimSource;
  state: SimStateView;
  framesReceived: number;
  frameRateHz: number;
  resolvedCount: number;
  missing: string[];
  typeMismatches: string[];
  reconnects: number;
  lastError: string | null;
  invalidReason: string | null;
  recording: { active: boolean; path: string | null; lines: number };
  ptt: { active: boolean; lastCommand: string | null };
}

/** Raw frame forwarded to the developer panel (throttled). */
export interface RawFrameView {
  monoMs: number;
  values: Record<string, number | number[] | string>;
}

export type NavDataState = 'no-root' | 'importing' | 'ready' | 'error';

export interface NavDataStatus {
  state: NavDataState;
  root: string | null;
  /** AIRAC cycle of fixes/navaids (what the in-sim GPS uses). */
  cycle: string | null;
  usingCustomData: boolean;
  progress: { dataset: string; rows: number | null } | null;
  datasets: {
    dataset: string;
    rows: number;
    rejected: number;
    cycle: string | null;
    importedAt: number;
  }[];
  error: string | null;
}

export interface AirportInfoView {
  icao: string;
  name: string;
  /** apt.dat (scenery) elevation. */
  elevationFt: number;
  /** earth_aptmeta.dat (ARINC, same source as the GPS); null if absent. */
  navElevationFt: number | null;
  lat: number;
  lon: number;
  transitionAltFt: number | null;
  transitionLevelFl: number | null;
  source: string;
  cycle: string | null;
  runways: {
    ends: { ident: string; headingTrueDeg: number; displacedThresholdFt: number }[];
    lengthFt: number;
    widthFt: number;
  }[];
  frequencies: { kind: string; khz: number; name: string }[];
  approaches: { ident: string; name: string }[];
}

export interface FlightPlanState {
  request: FlightPlanRequest | null;
  plan: FlightPlan | null;
  /** Human-readable problems from building/importing (navdata, file checks). */
  issues: string[];
  warnings: string[];
}

export interface FlightStateView {
  phase: FlightPhase | null;
  nextWaypoint: string | null;
  nextApproachFix: string | null;
  distDestNm: number | null;
  runway: string | null;
  approach: string | null;
  contextIssues: string[];
}

export interface RendererApi {
  getSettings(): Promise<SimSettings>;
  updateSettings(patch: Partial<SimSettings>): Promise<SimSettings>;
  chooseReplayFile(): Promise<string | null>;
  startRecording(): Promise<{ path: string } | { error: string }>;
  stopRecording(): Promise<{ path: string | null }>;
  openRecordingsFolder(): Promise<void>;
  onTelemetry(cb: (t: NormalizedTelemetry) => void): () => void;
  onStatus(cb: (s: SimStatus) => void): () => void;
  onRawFrame(cb: (f: RawFrameView) => void): () => void;
  getNavDataStatus(): Promise<NavDataStatus>;
  chooseXPlaneRoot(): Promise<NavDataStatus>;
  reimportNavData(): Promise<NavDataStatus>;
  lookupAirport(ident: string): Promise<AirportInfoView | null>;
  onNavDataStatus(cb: (s: NavDataStatus) => void): () => void;
  getFlightPlan(): Promise<FlightPlanState>;
  buildFlightPlan(req: FlightPlanRequest): Promise<FlightPlanState>;
  loadScenarioFlightPlan(): Promise<FlightPlanState>;
  importFms(): Promise<FlightPlanState | null>;
  exportFms(): Promise<{ path: string } | { error: string } | null>;
  getFlightState(): Promise<{ view: FlightStateView; recent: AnyFlightEvent[] }>;
  onFlightState(cb: (v: FlightStateView) => void): () => void;
  onFlightEvent(cb: (e: AnyFlightEvent) => void): () => void;
  getMapFeatures(req: MapFeaturesRequest): Promise<MapNavFeatures | null>;
  getMapPlan(): Promise<MapPlanFeatures>;
  onMapPlan(cb: (p: MapPlanFeatures) => void): () => void;
}

export interface MapFeaturesRequest {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  zoom: number;
}

export const IPC = {
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  chooseReplayFile: 'replay:choose',
  startRecording: 'recording:start',
  stopRecording: 'recording:stop',
  openRecordingsFolder: 'recording:open-folder',
  telemetry: 'push:telemetry',
  status: 'push:status',
  rawFrame: 'push:raw-frame',
  navdataStatus: 'navdata:status',
  navdataChooseRoot: 'navdata:choose-root',
  navdataReimport: 'navdata:reimport',
  navdataAirport: 'navdata:airport',
  navdataPush: 'push:navdata',
  fpGet: 'flightplan:get',
  fpBuild: 'flightplan:build',
  fpScenario: 'flightplan:scenario',
  fpImport: 'flightplan:import-fms',
  fpExport: 'flightplan:export-fms',
  fsGet: 'flightstate:get',
  fsView: 'push:flightstate',
  fsEvent: 'push:flight-event',
  mapFeatures: 'map:features',
  mapPlan: 'map:plan',
  mapPlanPush: 'push:map-plan',
} as const;
