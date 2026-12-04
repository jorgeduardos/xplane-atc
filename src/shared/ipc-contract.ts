// Zod-free IPC contract: safe to import from the sandboxed preload
// (which can only require 'electron'). Schemas live in ./ipc.ts.
import type { NormalizedTelemetry } from './telemetry';
import type { FlightPlan } from '../core/flightplan/types';
import type { FlightPlanRequest } from '../core/flightplan/build';
import type { AnyFlightEvent, FlightPhase } from '../core/events/types';
import type { MapNavFeatures, MapPlanFeatures } from './geojson';
import type { AiSettings } from '../core/ai/settings';
import type { AiConnState, TranscriptEntry } from '../core/ai/provider';
import type { BudgetStatus, SpendTotals } from '../core/ai/budget';
import type { UsageRecord, UsageTokens } from '../core/ai/usage';
import type { ToolCallRecord } from '../core/ai/tools/record';
import type { AtcView } from '../core/atc/view';

export type { AiSettings, AiConnState, TranscriptEntry, BudgetStatus, UsageRecord, ToolCallRecord };

export type { MapNavFeatures, MapPlanFeatures };

export type { FlightPlan, FlightPlanRequest, AnyFlightEvent, FlightPhase };

export type SimSource = 'xplane-web' | 'mock' | 'replay';

/** An imported FAA MVA chart (D-008). */
export interface MvaChartView {
  id: string;
  label: string;
  version: string | null;
  sourceFile: string;
  sectors: number;
  importedAtMs: number;
}

export type MockScenarioId = 'kdwh-departure' | 'kdwh-kgls-rnav14';

export interface SimSettings {
  source: SimSource;
  host: string;
  port: number;
  staleAfterMs: number;
  replayPath: string | null;
  replaySpeed: number;
  mockSpeed: number;
  /** Which mock scenario file drives the mock source. */
  mockScenario: MockScenarioId;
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

/** API key status. The key itself never crosses IPC. */
export interface SecretStatus {
  configured: boolean;
  last4: string | null;
  encryptionAvailable: boolean;
}

export interface AiStatus {
  provider: AiSettings['provider'];
  model: string;
  voice: string;
  conn: AiConnState;
  budget: BudgetStatus;
  keyed: boolean;
  lastError: string | null;
  key: SecretStatus;
  atc: AtcView;
}

export interface UsageSummary {
  totals: SpendTotals;
  sessionResponses: number;
  sessionTokens: UsageTokens;
  /** Session cost divided by connected time; null until a few minutes have passed. */
  costPerHourUsd: number | null;
  unpricedRecords: number;
  pricingVersion: string;
  pricingIssue: string | null;
  recent: UsageRecord[];
  toolCalls: ToolCallRecord[];
}

export interface AtcAudioView {
  itemId: string;
  pcm16: Int16Array;
}

export interface PlaybackView {
  itemId: string | null;
  playedMs: number;
  playing: boolean;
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
  getMvaCharts(): Promise<MvaChartView[]>;
  /** Opens a file dialog in main; returns the charts and any per-file errors. */
  importMvaCharts(): Promise<{ charts: MvaChartView[]; errors: string[] }>;
  removeMvaChart(id: string): Promise<MvaChartView[]>;
  getMapPlan(): Promise<MapPlanFeatures>;
  onMapPlan(cb: (p: MapPlanFeatures) => void): () => void;
  // AI (the API key is write-only from here)
  getAiStatus(): Promise<AiStatus>;
  getAiSettings(): Promise<AiSettings>;
  updateAiSettings(patch: Partial<AiSettings>): Promise<AiSettings | { error: string }>;
  setApiKey(key: string): Promise<SecretStatus | { error: string }>;
  clearApiKey(): Promise<SecretStatus>;
  aiConnect(): Promise<AiStatus>;
  /** Clears all ATC clearances and assignments (new flight / testing). */
  atcReset(): Promise<AiStatus>;
  aiDisconnect(): Promise<AiStatus>;
  aiSendText(text: string): Promise<string>;
  getTranscript(): Promise<TranscriptEntry[]>;
  getUsage(): Promise<UsageSummary>;
  /** Fire-and-forget, low latency. */
  aiPtt(active: boolean): void;
  aiAudio(pcm16: Int16Array): void;
  aiPlayback(p: PlaybackView): void;
  onAiStatus(cb: (s: AiStatus) => void): () => void;
  onTranscript(cb: (t: TranscriptEntry) => void): () => void;
  onAtcAudio(cb: (a: AtcAudioView) => void): () => void;
  onAiLog(cb: (line: string) => void): () => void;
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
  mvaList: 'mva:list',
  mvaImport: 'mva:import',
  mvaRemove: 'mva:remove',
  mapPlan: 'map:plan',
  mapPlanPush: 'push:map-plan',
  aiStatus: 'ai:status',
  aiSettingsGet: 'ai:settings:get',
  aiSettingsUpdate: 'ai:settings:update',
  aiKeySet: 'ai:key:set',
  aiKeyClear: 'ai:key:clear',
  aiConnect: 'ai:connect',
  atcReset: 'atc:reset',
  aiDisconnect: 'ai:disconnect',
  aiSendText: 'ai:send-text',
  aiTranscript: 'ai:transcript',
  aiUsage: 'ai:usage',
  aiPtt: 'ai:ptt',
  aiAudio: 'ai:audio',
  aiPlayback: 'ai:playback',
  aiStatusPush: 'push:ai-status',
  aiTranscriptPush: 'push:ai-transcript',
  aiAudioPush: 'push:ai-audio',
  aiLogPush: 'push:ai-log',
} as const;
