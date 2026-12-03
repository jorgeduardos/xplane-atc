# Architecture

> Status: **Phase 1 implemented** (2026-12-02): `src/core/sim`, `src/core/telemetry`, `src/shared` match §4. Later sections are still design. Interfaces below are the
> contract for Phase 1–3 and will move into `src/core/**` as code. Anything marked
> *VERIFY* must be confirmed against a running simulator or the API reference
> before it is relied on.

## 1. Guiding principles

1. **Deterministic core, language at the edge.** All aviation math, flight state,
   clearance state, validation and event timing live in plain, testable
   TypeScript with no Electron or network dependency. The AI turns structured
   intent into speech and speech into structured intent. It never owns state.
2. **No fabricated aviation data.** Every datum carries a source and an
   availability flag. When data is missing the system says so, both to the UI
   and to the model, and position-dependent behavior stops.
3. **Event-driven AI usage.** Telemetry runs at 10 Hz locally. The model sees
   compact snapshots only when an event or a pilot transmission requires it.
4. **Main process owns secrets and sockets.** The renderer is an untrusted view.
5. **Every boundary is validated.** Simulator payloads, navdata files, imported
   flight plans, IPC messages and model tool arguments all pass through `zod`
   schemas.

## 2. Process and module layout

```
┌──────────────────────────── Electron main (Node) ─────────────────────────────┐
│                                                                               │
│  SimAdapter ──► TelemetryNormalizer ──► TelemetryBus (10 Hz, typed)           │
│  (xplane-web | mock | replay)                │                                │
│                                              ├──► Recorder (SQLite/NDJSON)    │
│                                              ▼                                │
│  NavDataService ◄──────────────── FlightStateEngine ──► EventBus ──┐          │
│  (SQLite, cycle-tracked)                (phase FSM,       (prioritized,        │
│        ▲                                 geometry)         debounced)          │
│        │                                     │                     │          │
│  FlightPlanStore  ClearanceStore ◄──── AtcEngine ◄─────────────────┘          │
│  (filed/cleared)  (assignments,        (facility routing, proposal,           │
│                    readbacks)           validation, compliance, scheduler)    │
│                                              │  ▲                             │
│                                   TransmissionQueue  ToolRouter (zod)         │
│                                              │  │                             │
│                                              ▼  │                             │
│  CostMeter/BudgetGuard ◄──────────── AiProvider (openai-realtime | mock)      │
│                                              ▲ │ audio (PCM16 24 kHz)        │
│  PttController (keyboard hook | X-Plane cmd | gamepad via renderer)          │
└──────────────────────────────────────────────┼─┼──────────────────────────────┘
                     contextBridge (typed, validated IPC)
┌──────────────────────────── Renderer (Svelte, sandboxed) ─────────────────────┐
│ Dashboard · Map (MapLibre) · Flight plan · Comms transcript · Settings ·      │
│ Usage · Developer panel · AudioIO (getUserMedia → AudioWorklet → PCM16)       │
└───────────────────────────────────────────────────────────────────────────────┘
```

Why audio capture happens in the renderer: Chromium's `getUserMedia` plus an
`AudioWorklet` is the most reliable cross-platform capture and playback path in
Electron, with device selection for free. The renderer never sees the API key.
It streams PCM frames to main over a `MessagePort`, and main forwards them to
OpenAI only while PTT is held.

## 3. Repository structure

Single package (no monorepo overhead yet). Module boundaries are enforced with
`dependency-cruiser` rules: `core/**` may not import `electron`, `main/**` or
`renderer/**`.

```
xplane-atc/
├── electron.vite.config.ts      # electron-vite: main / preload / renderer builds
├── electron-builder.yml
├── src/
│   ├── main/                    # Electron lifecycle, windows, IPC handlers, wiring
│   │   ├── ipc/                 # one file per channel group, zod-validated
│   │   ├── secrets.ts           # safeStorage-backed credential store
│   │   └── app.ts               # composition root
│   ├── preload/                 # contextBridge API (typed from shared/ipc)
│   ├── renderer/                # Svelte 5 + Tailwind UI
│   │   ├── lib/audio/           # capture + playback worklets, radio FX
│   │   ├── lib/components/MapPanel.svelte  # MapLibre (D-018); layers from core/map
│   │   └── routes/…             # dashboard, plan, comms, settings, usage, dev
│   ├── shared/                  # types + zod schemas shared across processes
│   │   ├── ipc.ts               # channel contracts
│   │   ├── telemetry.ts         # NormalizedTelemetry schema
│   │   └── units.ts             # branded unit types
│   └── core/                    # pure TS, unit-tested, no Electron
│       ├── sim/                 # SimAdapter + xplane-web, mock, replay
│       ├── telemetry/           # normalizer, staleness, recorder
│       ├── geo/                 # great-circle, magvar, wind, XTE, intercepts
│       ├── navdata/             # parsers (apt.dat, earth_*.dat, CIFP, OpenAir,
│       │                        #   atc.dat), importer, repository, cycle checks
│       ├── flightplan/          # model, FMS import/export, route parser
│       ├── flightstate/         # phase FSM, detectors, event generation
│       ├── events/              # EventBus, debounce, priority, cooldown
│       ├── atc/                 # facilities, clearances, validation, compliance,
│       │                        #   phraseology, scheduler, readback compare
│       ├── ai/                  # AiProvider, openai-realtime, mock, tools, prompts
│       ├── audio/               # PTT state machine, transmission queue (main side)
│       ├── cost/                # pricing registry, usage meter, budget guard
│       ├── storage/             # SQLite (node:sqlite, D-002), migrations
│       └── debrief/             # measured deviations + AI narrative
├── fixtures/
│   ├── scenarios/kdwh-kgls-rnav14.json
│   ├── telemetry/               # recorded sessions (NDJSON, gzipped)
│   └── navdata-synthetic/       # invented ZZ* data in the formats, for unit tests
├── tests/
│   ├── unit/ integration/ e2e/  # vitest / vitest / playwright-electron
└── docs (root *.md)
```

## 4. Simulator integration

### 4.1 Facts from the X-Plane Web API (verified against docs 2026-12-02)

| Item | Value |
|---|---|
| Transport | REST `http://localhost:8086/api/v3/…`, WebSocket `ws://localhost:8086/api/v3` |
| Discovery | `GET /api/capabilities` → supported versions (v1 12.1.1, v2 12.1.4, v3 12.4.0) |
| IDs | DataRef/command names resolve to numeric IDs via `GET /datarefs?filter[name]=…`. IDs are stable per sim session only, so they are re-resolved on every (re)connect |
| Push rate | documented 10 Hz, **~7.5 Hz observed live** (12.4.4). Changed values only. The first push is a full snapshot |
| Strings | `data` (byte) datarefs are base64 on REST and WebSocket (verified live) |
| WS client | must use the `ws` package. Node's global WebSocket reuses fetch's keep-alive connection and drogon refuses the upgrade (verified live) |
| Commands | `command_subscribe_is_active` pushes press/release. **This enables yoke PTT through X-Plane's own joystick binding** |
| Access | localhost only, unauthenticated. "Disable incoming traffic" network setting gives 403 |
| Lists | Empty until a flight is loaded. The adapter must treat "connected, no flight" as its own state |

Installed sim (this machine): **X-Plane 12.4.4-r2**, so v3 is available.

### 4.2 Adapter interface

```ts
// src/core/sim/SimAdapter.ts
export type SimConnectionState =
  | { kind: 'disconnected'; reason?: string; retryInMs?: number }
  | { kind: 'connecting' }
  | { kind: 'connected-no-flight'; simVersion: string }
  | { kind: 'resolving' }                       // name → id lookups
  | { kind: 'streaming'; simVersion: string; apiVersion: string };

export interface DataRefSpec {
  key: TelemetryKey;            // internal name, e.g. 'position.latDeg'
  name: string;                 // 'sim/flightmodel/position/latitude'
  index?: number | number[];
  valueType: 'float' | 'double' | 'int' | 'int_array' | 'float_array' | 'data';
  required: boolean;            // required → telemetry invalid without it
  fallbacks?: string[];         // alternative dataref names, tried in order
}

export interface SimAdapter {
  readonly id: 'xplane-web' | 'mock' | 'replay';
  connect(signal: AbortSignal): Promise<void>;
  disconnect(): Promise<void>;
  onState(cb: (s: SimConnectionState) => void): Unsubscribe;
  onRawFrame(cb: (f: RawFrame) => void): Unsubscribe;     // ~10 Hz
  onCommand(cb: (c: { name: string; active: boolean; at: number }) => void): Unsubscribe;
  diagnostics(): AdapterDiagnostics;   // resolved/missing refs, rates, errors
}

export interface RawFrame {
  receivedAt: number;                  // monotonic ms (performance.now based)
  wallClock: number;                   // epoch ms
  values: Partial<Record<TelemetryKey, number | number[] | string>>;
}
```

The adapter is **read-only** by construction: the X-Plane implementation has no
code path that sends `PATCH`, `dataref_set_values`, `command_set_is_active` or
`POST /flight`. A unit test asserts that the outbound message types belong to an
allowlist. Starting a flight on a runway via `POST /flight` is a convenient
optional feature for later, behind an explicit setting (see DECISIONS D-011).

### 4.3 Normalized telemetry schema

Units are part of the field name. Every snapshot carries quality metadata.

```ts
// src/shared/telemetry.ts  (zod schema is the source of truth; type inferred)
export interface NormalizedTelemetry {
  seq: number;
  t: { monoMs: number; epochMs: number; simZuluSec: number | null; simLocalDateDays: number | null };
  quality: {
    ageMs: number;                    // since last frame
    stale: boolean;                   // ageMs > staleAfterMs (default 1500)
    missing: TelemetryKey[];          // required keys absent this frame
    paused: boolean;
    simSpeed: number;                 // 1 = realtime
    groundSpeedMultiplier: number;    // sim/time/ground_speed
  };
  aircraft: {
    icaoType: string | null;          // 'PA28-161'
    tailNumber: string | null;        // acf tailnum (may differ from filed callsign)
    uiName: string | null;
  };
  position: {
    latDeg: number; lonDeg: number;
    altMslTrueFt: number;             // geometric, from elevation (m → ft)
    altIndicatedFt: number;           // pilot altimeter (baro-corrected)
    altPressureFt: number;            // standard atmosphere, used for FLs and Mode C
    altAglFt: number;
    vsFpm: number;
  };
  attitude: { pitchDeg: number; rollDeg: number; slipDeg: number };
  motion: {
    headingTrueDeg: number; headingMagDeg: number;
    trackTrueDeg: number; trackMagDeg: number;   // mag derived with sim magvar
    magVarDeg: number;                // east-positive = −sim/flightmodel/position/magnetic_variation (verified live)
    gsKt: number; iasKt: number; tasKt: number;
  };
  state: {
    onGround: boolean;                // any wheel on ground
    gearDownRatio: number | null;     // null for fixed gear if not meaningful
    enginesRunning: boolean[];
  };
  radios: {
    com1: { activeKhz: number; standbyKhz: number; powered: boolean | null };
    com2: { activeKhz: number; standbyKhz: number; powered: boolean | null };
    txSelect: 'com1' | 'com2' | 'unknown';
    nav1Khz: number; nav2Khz: number;
    xpdr: { code: string; mode: XpdrMode };     // code zero-padded octal string '4521'
    altimeterInHg: number;
  };
  nav: {
    hsiSource: 'nav1' | 'nav2' | 'gps1' | 'gps2' | 'unknown';
    gps: {
      activeWaypointId: string | null;
      distNm: number | null; bearingMagDeg: number | null;
      xtkDots: number | null;          // desired track: no verified dataref yet (geometric from cleared route)
    };
    cdiDots: number | null; gsDots: number | null; obsMagDeg: number | null;
    autopilot: { engaged: boolean; lateralMode: number | null; verticalMode: number | null;
                 selectedAltFt: number | null; approachStatus: 0 | 1 | 2 | null; gsStatus: 0 | 1 | 2 | null };
  };
  environment: {
    windDirTrueDeg: number | null; windKt: number | null;   // at aircraft
    visibilitySm: number | null; oatC: number | null;
    qnhInHg: number | null;                                 // sim weather QNH, not pilot setting
  };
}
export type XpdrMode = 'off' | 'standby' | 'on' | 'alt' | 'test' | 'ground' | 'ta' | 'tara' | 'unknown';
```

Aircraft-specific behavior (e.g. a third-party GPS that does not drive
`gps_nav_id`, or a transponder plugin with its own datarefs) goes through
`AircraftProfile` overrides keyed by `acf_ICAO` and author, which substitute
dataref specs or mark fields unavailable. The default profile uses only
Laminar `sim/…` datarefs. See DATAREFS.md for the verified list.

### 4.4 Connection lifecycle

`disconnected → connecting → connected-no-flight → resolving → streaming`.
Reconnect uses exponential backoff (0.5 s → 10 s, jittered). X-Plane pushes **only
changed values**, so `sim/time/zulu_time_sec` is subscribed as a required heartbeat:
it changes every frame while the sim runs, so silence while unpaused means stale. On reconnect the
adapter re-resolves all IDs. Staleness is measured in the normalizer: when
`ageMs > 1500` (configurable) or `paused`, the ATC engine enters **radar-loss
mode**. In that mode it stops vectors, altitude/heading compliance checks and
proactive position-based calls, and it can transmit "radar contact lost" if
airborne and the gap exceeds 10 s.

## 5. Navigation data

See DECISIONS D-004/D-005 and ATC_ENGINE.md §7 for validation rules.

**Primary source: the user's own X-Plane installation, read in place, never
redistributed.** That way the app and the aircraft GPS use the same procedures.

| Dataset | File (X-Plane 12) | Use |
|---|---|---|
| Airports, runways, frequencies | `Global Scenery/Global Airports/Earth nav data/apt.dat` (+ Custom Scenery overrides) | runway thresholds, headings, 1050–1056 freq rows |
| Airport metadata | `Resources/default data/earth_aptmeta.dat` | transition alt, ICAO region |
| Fixes / navaids / airways | `earth_fix.dat`, `earth_nav.dat`, `earth_awy.dat` | route resolution |
| Procedures | `Resources/default data/CIFP/<ICAO>.dat` (ARINC 424 derived) | SID/STAR/APPCH legs, restrictions |
| Holds, MSA, MORA | `earth_hold.dat`, `earth_msa.dat`, `earth_mora.dat` | holds; MSA/MORA are **display-only**, never used for vectoring |
| Airspace | `Resources/default data/airspaces/airspace.txt` (OpenAir) | class B/C/D boundaries |
| **ATC facilities and sectors** | `Resources/default scenery/1200 atc data/Earth nav data/atc.dat` | facility polygons with floor/ceiling, roles (`del/gnd/twr/tracon/ctr`), frequencies |
| Overrides | `Custom Data/` (Navigraph or other updates) takes precedence over `Resources/default data/` | cycle tracking |

Installed cycle on this machine: **AIRAC 2406** (`earth_nav.dat` header,
Navigraph/Jeppesen source). That is about 2.5 years stale relative to FAA's
current cycle, which is the main data risk (see §9).

**Secondary sources (public domain, cross-check and enrichment):** FAA CIFP
(current cycle) and FAA NASR 28-day subscription (frequency-to-facility
associations, ATIS/ASOS). These are used to **report discrepancies**, never to
silently replace sim procedures.

Import pipeline: parse → validate (zod row schemas, reject and count bad rows) →
write to `navdata.sqlite` with `dataset_cycle` rows recording source, cycle,
file hash and import time → R-tree index on lat/lon. Re-import happens when a
file hash or cycle changes.

## 6. Flight state machine

Phases are a **hierarchical** state machine. A small set of macro states covers
startup at any point. Detectors (pure functions over a sliding telemetry
window, plus nav context) propose transitions, and the FSM applies them with
hysteresis.

```
Macro: GROUND ─────────────► AIRBORNE ────────────► GROUND
        │                      │                       │
        ├ preflight            ├ initial_climb         ├ landing_rollout
        ├ clearance (IFR)      ├ departure             ├ runway_exit
        ├ pushback             ├ enroute_climb         └ taxi_to_parking
        ├ taxi_out             ├ cruise
        ├ holding_short        ├ descent
        ├ lined_up             ├ arrival
        └ takeoff_roll         ├ approach_transition
                               ├ final_approach
                               ├ missed_approach
                               └ holding
```

Key transitions (thresholds configurable; values here are defaults for light GA):

| From → To | Condition (all must hold for the dwell time) |
|---|---|
| any GROUND → takeoff_roll | on runway polygon ∧ GS > 30 kt ∧ track within 15° of runway heading, 2 s |
| takeoff_roll → initial_climb | !onGround for 3 s ∧ AGL > 50 ft |
| initial_climb → departure | AGL > 400 ft or > 2 nm from departure end |
| departure → enroute_climb | handed off to departure/center ∨ > 10 nm from field |
| climb → cruise | \|alt − cruise/assigned\| < 200 ft ∧ \|VS\| < 300 fpm, 30 s |
| cruise → descent | VS < −300 fpm for 20 s ∨ descent clearance issued |
| descent → arrival | within 30 nm of destination ∨ approach facility owns position |
| arrival → approach_transition | cleared approach ∧ (direct to IAF/IF ∨ on transition leg) |
| approach_transition → final_approach | passed FAF (geometric crossing, see ATC_ENGINE §5) |
| final_approach → missed_approach | climb > 200 ft above min altitude after descent ∨ passed MAP while airborne ∨ TOGA |
| final_approach → landing_rollout | onGround for 2 s on destination runway |
| airborne → holding | cleared hold ∧ at fix ∧ turning to outbound |

**Implementation status (Phase 2):** implemented in `src/core/flightstate/FlightStateEngine.ts`, with thresholds in `config.ts` (zod-validated defaults). Not yet detected, because they need clearances or geometry we don't have: `clearance` and `pushback` (Phase 4), `holding_short` (no hold-short line geometry imported), and `holding` (Phase 5). Until clearances exist, `arrival → approach_transition` fires on the **geometric crossing of the first approach fix** instead of "cleared approach". `departure → enroute_climb` uses distance only. Fix crossings are edge-triggered (not passed → passed between ticks, within 5 nm). Being beyond a fix when tracking starts is never a crossing. Approach fixes keep every CIFP role (e.g. KGLS UCENU is IF on the transition and FACF on the final).

**Starting mid-flight:** on the first valid frame, a `PhaseInitializer` derives
the phase from position (on runway, on ground elsewhere, or airborne), altitude
relative to the plan, distance to departure and destination, and approach
geometry. It emits `session.initialized { inferredPhase, confidence }`. The ATC
engine then picks the owning facility from `atc.dat` and greets accordingly
(e.g. on runway at a towered field means Tower context, IFR clearance pending).

## 7. Event architecture

```ts
export type EventPriority = 0 | 1 | 2 | 3;   // 0 = safety (altitude bust), 3 = info

export interface FlightEvent<T extends FlightEventType = FlightEventType> {
  id: string;                   // ulid
  type: T;
  at: { monoMs: number; epochMs: number };
  priority: EventPriority;
  phase: FlightPhase;
  payload: FlightEventPayloads[T];      // discriminated, zod-validated
  snapshotRef: number;                  // telemetry seq for replay
  dedupeKey: string;                    // e.g. 'altitude.deviation:3000'
}

export type FlightEventType =
  | 'sim.connected' | 'sim.disconnected' | 'sim.paused' | 'sim.resumed' | 'telemetry.stale'
  | 'aircraft.moving' | 'runway.entered' | 'runway.exited' | 'airborne' | 'landed'
  | 'altitude.reached' | 'altitude.deviation' | 'heading.deviation' | 'route.deviation'
  | 'waypoint.approaching' | 'waypoint.crossed'
  | 'airspace.entered' | 'airspace.exited' | 'facility.boundary.approaching'
  | 'tod.approaching' | 'iaf.approaching' | 'course.intercepted' | 'faf.crossed'
  | 'missed_approach.initiated'
  | 'radio.com.changed' | 'xpdr.code.changed' | 'xpdr.code.mismatch' | 'xpdr.mode.changed'
  | 'phase.changed' | 'session.initialized'
  | 'ptt.pressed' | 'ptt.released';
```

Pipeline per tick (10 Hz): `detectors → candidate events → hysteresis/dwell →
debounce → dedupe (dedupeKey within cooldown) → priority queue → EventBus`.
Each detector declares its `{ enterThreshold, exitThreshold, dwellMs,
cooldownMs }` in a config object validated at startup, overridable in settings.

Consumers: `AtcEngine` (decides whether ATC speaks), `Recorder`, `DebriefCollector`,
renderer (dev panel). **The AI never subscribes to the EventBus directly.**

## 8. AI integration (summary; full detail in OPENAI_INTEGRATION.md)

**Implementation (Phase 3):** `src/core/ai/` holds the provider interface (`provider.ts`), `OpenAIRealtimeProvider` (socket injected, so core does no network itself), `MockAiProvider`, `AiSession` (PTT edges → turns, ControllerTask scheduler, transcript), context tags (`context.ts`), prompt (`prompt.ts`), pricing/usage/budget, and `tools/` (router + read tools). Spoken forms are in `src/core/atc/phraseology.ts`. In main, `AiService` (`src/main/ai.ts`) builds the provider and owns reconnects and rotation. It is wired to `SecretStore` (safeStorage), `SqliteUsageLedger` and IPC. The renderer gets audio worklets (`public/*-worklet.js`), `comms.svelte.ts` and `CommsPanel.svelte`. The interface below is the design target; the shipped one differs slightly (`TurnContext` carries `respond`; `sendPilotText` exists for typed input).

```ts
export interface AiProvider {
  readonly id: 'openai-realtime' | 'mock';
  connect(cfg: AiSessionConfig): Promise<void>;
  close(): Promise<void>;
  // audio
  beginPilotTransmission(): void;            // clear input buffer, cancel/truncate ATC audio
  appendPilotAudio(pcm16: Int16Array): void; // only while PTT active
  endPilotTransmission(ctx: TurnContext): void;   // commit + response.create
  // proactive
  requestControllerTransmission(task: ControllerTask): Promise<TransmissionHandle>;
  // tools
  setToolRouter(router: ToolRouter): void;
  onAudio(cb: (chunk: Int16Array, meta: AudioMeta) => void): Unsubscribe;
  onTranscript(cb: (t: TranscriptEvent) => void): Unsubscribe;
  onUsage(cb: (u: UsageRecord) => void): Unsubscribe;
  onState(cb: (s: AiConnectionState) => void): Unsubscribe;
}
```

`ToolRouter` gets name and raw JSON args from the model, validates with zod,
checks the tool's capability class (`read` vs `session-mutation`), runs it
against core services, and returns a standard envelope:

```ts
interface ToolResult<T> {
  ok: boolean;
  data?: T;
  unavailable?: { field: string; reason: 'not_in_navdata' | 'sim_not_providing' | 'stale' | 'unknown_identifier' }[];
  error?: { code: string; message: string };
  meta: { at: string; sources: DataSource[]; navCycle?: string; units: Record<string, string> };
}
```

## 9. Key technical and aviation risks

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | Sim navdata is AIRAC 2406 (stale) | Procedures and fixes may differ from current charts. FAA CIFP would mismatch the GPS | Use sim data as authoritative for the session. Show the cycle prominently. Generate an FAA diff report. Recommend a Navigraph update (user decision) |
| R2 | Model speaks an instruction that bypasses validation | Unrealistic or contradictory clearances | Engine-generated canonical phraseology. Transcript audited against ClearanceStore. Mismatch logged and corrected in a follow-up transmission (ATC_ENGINE §6) |
| R3 | No verified MVA data | Vectoring could put the aircraft below safe altitudes | Vectoring disabled by default. Use published transitions. FAA MVA chart import is a later, optional task (DECISIONS D-008) |
| R4 | Realtime latency and cost drift | Breaks immersion and the budget | Mini model in economy mode. Strict proactive policy. Cost meter and hard budget guard. Benchmarks on recorded sessions |
| R5 | Global PTT key-up on macOS | `globalShortcut` has no key-up event | Native hook (`uiohook-napi`, needs Accessibility permission) or the X-Plane command subscription (`sim/operation/contact_atc_ptt`) bound to a yoke button |
| R6 | X-Plane's own ATC also reacts to its PTT command | Double ATC | Instruct the user to disable X-Plane ATC voice, or bind an unused command. *VERIFY* on the running sim |
| R7 | Third-party avionics don't drive Laminar GPS datarefs | Missing waypoint, XTK and approach state | AircraftProfile overrides. Fall back to geometric computation against the cleared route (always available) |
| R8 | 60-minute Realtime session cap; network drops | Lost conversational context | Session rotation with a compact text summary and replay of active clearances (OPENAI_INTEGRATION §7) |
| R9 | apt.dat frequency rows are not authoritative for sector ownership | Wrong facility | `atc.dat` polygons for ownership. NASR cross-check. Ambiguities surfaced in the UI |
| R10 | 10 Hz telemetry and sim time acceleration | Event timing errors | All timing in sim-scaled time. Detectors are rate-aware. ATC is suspended when simSpeed ≠ 1 (configurable) |
