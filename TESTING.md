# Testing

## Layers

| Layer | Tool | Scope |
|---|---|---|
| Unit | Vitest | geo math (property tests with `fast-check`), unit conversion, phraseology rendering, parsers (apt.dat, CIFP, OpenAir, atc.dat) on small fixtures, detectors, FSM transitions, validation rules, readback comparison, cost math |
| Contract | Vitest | zod schemas for IPC, tool args and results. JSON Schema export snapshot. Outbound X-Plane message allowlist (read-only guarantee) |
| Integration | Vitest | `ReplayAdapter` → normalizer → FSM → events → AtcEngine → `MockAiProvider` (with a real ToolRouter). Golden event and transmission sequences |
| Navdata parsers / repository | Vitest | `tests/unit/navdata`, run on `fixtures/navdata-synthetic` (invented ZZ* idents in the open South Atlantic, no real data) through the full import → query pipeline |
| Flight plan | Vitest | `tests/unit/flightplan`: route parser and `.fms` on a synthetic fake lookup. Installed-data test builds the scenario plan, round-trips `.fms`, and expands real airways near Houston **picked from the DB at runtime** (no hardcoded airway data) |
| Flight state | Vitest | `tests/unit/flightstate`: synthetic golden flight (event sequence, determinism), stale/pause gating, radio debounce, rejected takeoff, missed approach, mid-flight init, lift-off regression. Trajectories from `tests/helpers/flightGen.ts` (straight segments, not a flight model) |
| Map features | Vitest | `tests/unit/map`: bbox queries, zoom thinning, closed runway rings, plan overlay labels (synthetic navdata) |
| AI | Vitest | `tests/unit/ai`: pricing/cached-token billing, budget limits, tool router (untrusted calls, read-only class, output cap), read tools on synthetic navdata, `[RADAR]`/`[FREQ]`, stale aging, FAA spoken forms, Realtime provider against a scripted fake socket (session config, turn order, truncation, tool loop cap, usage, budget gate, setup errors), mock provider, PTT machine, scheduler and radar-contact-lost |
| ATC engine | Vitest | `tests/unit/atc`: CRAFT clearance text on synthetic navdata, TRACON cap, rejections, readback correct, incorrect and missing, altitude and direct rules, deviation, squawk and no-readback detectors, tools through the router, the offline-mock clearance flow, squawk allocation; `handoffs.test.ts`: takeoff and landing rules, runway readback, tower→departure, boundary, arrival and ground handoffs with check-in, no frequency invented. METAR parsing and the METAR/sim/none wind choice; facility-name cleanup. Installed data: KDWH departure → Houston Departure 119.7, KGLS approach 134.45, KCLL names and 60 nm approach reach, X-Plane's newest METAR file parses ; `approach.test.ts`: approach names and pilot wording, clearance from the route fix, radar-only, no off-route joins, readback corrections, proactive clearance, procedure altitude monitoring, tower handoff, landing on the approach runway, missed approach (reported and detected). Installed data: KGLS RNAV 14 transitions, FOMAH without altitude, missed hold DELVE, KCLL ILS 35 name |
| Navdata in Electron | manual / scratch smoke | `NavDataManager` (main) imports through a `?modulePath` worker that Vitest can't load. Verified by launching the built app with a fresh userData: import in ~6 s, KGLS lookup, schema v1→v2 rebuild |
| Navdata integration | Vitest (opt-in: `XPLANE_ROOT` env) | `tests/integration/installed-navdata.test.ts` imports the real installed data (~7 s) and asserts the scenario expectations in ATC_ENGINE §7. Skipped in CI |
| Live sim | manual + `probe:datarefs` | dataref availability, rates, PTT command latency |
| E2E | Playwright (Electron) | app launches with mock sim and mock AI. Dashboard updates. Settings persist. The API key never appears in renderer memory or the DOM |
| AI benchmark | custom runner (paid, manual) | recorded sessions × model → latency p50/p95, cost per hour, transcript-audit error rate, readback-check accuracy |

No unit or integration test may call OpenAI or require X-Plane.

## Mocks and recordings

- **MockSimAdapter**: deterministic kinematic scripts (`fixtures/scenarios/*.json`): takeoff roll, climb to altitude, turn, level, deviation injection, frequency change, squawk change, missed approach, pause, disconnect.
- **Recordings**: `RawFrame` NDJSON (gzipped) with a header (sim version, aircraft, dataref map, app version). Replay is speed-adjustable and deterministic (monotonic timestamps).
- **MockAiProvider**: scripted dialogues. Pilot lines come in as text. Assertions cover tool calls and ControllerTask output.

## Initial end-to-end scenario (fixture, not production code)

`fixtures/scenarios/kdwh-kgls-rnav14.json`: PA-28-161, callsign N31634, IFR
KDWH 17R → KGLS RNAV (GPS) 14 via FOMAH, 3,000 ft, start on the runway.

Steps and expected behavior:
1. Pilot requests IFR clearance on Clearance Delivery (or Tower if Delivery is unavailable in navdata) → clearance with squawk → correct readback → no correction.
2. Takeoff request → takeoff clearance 17R → airborne → handoff to departure.
3. Check-in → radar contact → route and altitude.
4. Approach → direct FOMAH, cross at or above 3,000, cleared RNAV 14 approach → contact tower before SWANE.
5. Landing clearance → landed → exit and ground.

Fault injections (each its own test):
- incorrect altitude readback (2,000 vs 3,000) → correction phrase, nothing instructional,
- unexpected turn > 30° off the cleared route → route-deviation call,
- altitude bust ±300 ft → altitude call once per cooldown,
- tuning a wrong frequency at handoff → silence on that frequency, then (after timeout) the previous facility tries on the old frequency,
- missed approach at the MAP → missed-approach handling and re-sequencing,
- telemetry stall 15 s airborne → radar-contact-lost behavior. No position-based instructions.

## Commands

```
npm test            # unit + contract + integration
XPLANE_ROOT=… npm test  # adds installed-data checks
npm run probe:datarefs  # live sim
```

## Current coverage (Phase 1)

| Test | What it proves |
|---|---|
| `unit/units` | conversions, angle math, octal squawk formatting |
| `unit/normalizer` | sim units → schema, null-not-zero, mag var derivation, track hold, stale vs paused, base64 strings |
| `unit/xplane-adapter` | resolve → subscribe → merged frames, read-only guarantee, no-flight state, missing optional and required refs, subscribe-failure isolation, reconnect with ID re-resolution, unreachable backoff, PTT commands |
| `unit/telemetry-service` | staleness watchdog emits once, recovers, ignores pause |
| `unit/boundaries` | core/shared never import electron/main/renderer. The preload imports only electron and the zod-free contract |
| `integration/record-replay` | mock → recorder → replay gives identical normalized telemetry. The mock scenario behaves as scripted |
| `integration/installed-datarefs` (opt-in) | every catalogue DataRef exists in the installed sim with the expected type |
| `tests/unit/atc/vectors.test.ts` | Intercept headings (5° steps, 20–30°), join ≥ 2 nm outside the gate, altitude = max(MVA path, FAF), join moved out to stay below the glidepath, uncovered path refused, engine phraseology and readback, no charts / no variation refused, `clear_approach` fallback, a simulated aircraft flying the positioning heading until the engine turns it to final and it is established, proactive start, direct ends vectoring, MVA-checked descents. Opt-in (XPLANE_ROOT + MVA_DIR): KGLS R14 vectors with the real I90 charts (SWANE 1800, 3° path) |
| `tests/unit/mva` | XML reader (namespaces, entities, DTD refused), AIXM MVA parser (sectors, holes, lon/lat order, strict rejections), index (holes, highest of overlapping charts, uncovered paths, label points), store (import, dedupe, persist, remove, whole-file refusal). Opt-in `tests/integration/mva-faa.test.ts` with `MVA_DIR`: I90 FUS3/FUS5 parse whole (29/25 sectors), FOMAH 1700/3000, KDWH→FOMAH→KGLS fully covered |

Playwright E2E is deferred to Phase 3, when there are user flows worth automating. Phase 1 was smoke-tested by launching the built app in mock mode and against an absent sim.
