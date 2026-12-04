# Roadmap

Legend: ☐ todo · ◐ in progress · ☑ done. The vertical slice comes first: **live
telemetry, then the AI correctly answering "say altitude / where am I" through
function calling.**

## Phase 0 — Design ☑ (2026-12-02)
- ☑ Review X-Plane Web API (v1–v3) and OpenAI Realtime GA docs
- ☑ Verify DataRef paths against the installed DataRefs.txt (12.4.4)
- ☑ Validate test-scenario navdata in the installed CIFP and apt.dat (AIRAC 2406)
- ☑ Architecture, interfaces, telemetry schema, FSM, events, tool design, cost model
- ☑ Owner decisions: D-006, D-015, D-016 and the Proposed items, all accepted 2026-12-02

## Phase 1 — Simulator connection (vertical slice, part 1) ☑ (2026-12-02; 4 minor live checks open)
1. ☑ Scaffold: electron-vite 6 + Vite 8 + Svelte 5 + TS 6 strict + Tailwind 4 + Vitest 5 + Prettier. Secure window (contextIsolation, sandbox, no nodeIntegration, CSP, navigation and window.open blocked, IPC sender check). Module boundaries are enforced by `tests/unit/boundaries.test.ts` instead of ESLint/dependency-cruiser (lighter; revisit if rules grow).
2. ☑ `shared/telemetry.ts` zod schema plus `shared/units.ts`.
3. ☑ `XPlaneWebAdapter`: capabilities/version discovery, per-name ID resolution, no-flight detection, WS subscribe with failed-ref isolation, base64 strings, PTT command subscription, reconnect with jittered backoff and ID re-resolution, outbound allowlist plus GET-only enforcement (tested against an in-memory fake API).
4. ☑ `npm run probe:datarefs` run live: 59/59 resolved. Findings in DATAREFS.md (WS client bug fixed, wind/magvar/track corrected). Catalogue verified against the installed DataRefs.txt by `test:navdata`-style opt-in test (all 59 names and types match).
5. ☑ Normalizer (units, null-not-zero, mag var derived from psi − mag_psi, track hold below 3 kt), staleness watchdog (zulu_time_sec heartbeat), pause handling.
6. ☑ Recorder (gzipped NDJSON deltas plus command events), `ReplayAdapter` (timed and synchronous), `MockSimAdapter` (scripted kinematics: takeoff, climb, turn, PTT, frequency change, altitude deviation, pause, dropout).
7. ☑ Dashboard (telemetry tiles, source switcher, recording, diagnostics) and Developer tab (raw vs normalized).
- **Exit:** ☑ mock and replay verified end-to-end. ☑ live PA-28 telemetry in the built app (~7.5 Hz, which is X-Plane's actual push rate). ☑ 60 s live recording replays identically (values exact, timing ±1 ms). Kept as a fixture. ☐ reconnect across a sim restart (tested only against the fake server).

**Live verification checklist (needs X-Plane running):**
- Disable X-Plane ATC (D-016). Bind a yoke button or key to `sim/operation/intercom_ptt` (`contact_atc_ptt` opens X-Plane's own ATC, verified).
- Load the AeroSphere PiperWarrior on KDWH 17R. Run `npm run probe:datarefs -- --seconds 30` and press PTT a few times during the run.
- ☑ wind source, ☑ magnetic variation sign, ☑ base64 strings on WS, ☑ track semantics.
- ☑ PTT press/release on `intercom_ptt` (command events are not quantized to the dataref rate), ☑ updates while paused (none; paused flag first), ☑ COM2 selection, ☑ `gps_nav_id` with a GPS plan.
- ☑ sim clock 1:1 with wall clock when unpaused. Zulu can jump, so time logic uses the wall clock.
- ☐ reconnect across a sim restart while the app is running (only remaining Phase 1 check).
- `npm run dev` → X-Plane source → record 10 min → replay.

## Phase 2 — Flight context
- ☑ Navdata importer: apt.dat (runways, freqs, Custom Scenery overrides), earth_fix/nav/awy, OpenAir airspace, atc.dat → node:sqlite with R-tree, cycle and fingerprint tracking. CIFP parsed lazily per airport (legs, fix roles, transitions/final/missed). Verified against installed 2406 data (opt-in test).
  - ☑ Wired into main: worker-thread import (~6 s first run, instant when unchanged), X-Plane folder auto-detection plus picker, status panel with cycle age, Airport lookup tab. Cache in `userData/navdata.sqlite`, rebuilt on schema change.
  - ☑ earth_aptmeta.dat (ARINC elevation and transition altitude/level) kept alongside apt.dat.
  - ☐ Not imported: markers, GS, FPAP/GLS, holds file (earth_hold.dat). CIFP leg geometry (arcs, CF/DF construction) is Phase 5.
- ☑ Geo library (great circle, cross/along track, wind triangle, turn radius, intercepts, descent, point in polygon) with unit tests. ☐ property tests.
- ☑ Flight plan model (zod), `buildFlightPlan` from filed inputs to navdata-resolved waypoints (runway, SID/STAR/approach and transition checks). Route parser: DCT, airways with direction rules, nearest-duplicate resolution, issues instead of guesses. X-Plane `.fms` v1100 import (positions checked against navdata, cycle mismatch warning) and export to `Output/FMS plans`. Editor tab, persisted in `userData/flightplan.json`. Scenario fixture `fixtures/flightplans/n31634-kdwh-kgls.json` (filed inputs only).
  - ☐ Not yet: lat/lon tokens and SID/STAR names inside route strings; SID/STAR/approach legs are not expanded into the waypoint list (Phase 5 leg geometry). ForeFlight: investigate exported route formats (FPL/GPX/KML), no private APIs.
- ☑ MapLibre map (D-018): aircraft, track trail, filed route, approach overlay with fix roles, airports, runways, VOR/NDB, fixes, class B/C/D airspace, follow mode. Fully offline: navdata only, no tiles.
  - ☐ Cleared route overlay (needs ClearanceStore, Phase 4). ☐ Optional bundled basemap (coastlines).
- ☑ Flight state FSM (`src/core/flightstate`), detectors, EventBus (`src/core/events`), mid-flight initialization. Pure and deterministic, on a sim-scaled clock (frozen while paused or stale). Wired into main with nearby-runway refresh. Phase chip, flight-state card, and event log in the Developer tab.
  - ☐ Deferred, documented in ARCHITECTURE §6: `clearance`, `pushback`, `holding_short` and `holding` phases, altitude/heading/route deviation and squawk-mismatch detectors (need ClearanceStore, Phase 4), airspace and facility-boundary events (Phase 4), TOD (Phase 5).
- **Exit:** replaying a KDWH→KGLS recording produces the expected phase and event sequence (golden test).
  - ☑ Synthetic golden flight (ZZAA→ZZBB, ramp to ramp) plus an opt-in golden that flies a generated trajectory over the real KDWH 17R → FOMAH → RNAV 14 plan built from installed navdata.
  - ☐ Needs a **real recorded** KDWH→KGLS flight from X-Plane (user to fly and record) to replace the generated trajectory.

## Phase 3 — AI communications (vertical slice, part 2)
- ☑ Secrets: OS credential storage via Electron `safeStorage` (async API, Keychain on macOS), write-only from the renderer. AI settings (`ai-settings.json`). Pricing registry (`userData/pricing.json`, seeded from `src/core/ai/pricing.default.json`). Usage ledger (`usage.sqlite`). `BudgetGuard` checked before every billable send (session/day/month limits).
- ☑ Audio: AudioWorklet capture (24 kHz PCM16, forwarded only while keyed, mic open only while connected to OpenAI) and playback (reports played ms for truncation). PTT state machine: X-Plane `intercom_ptt`/`contact_atc_ptt` command plus an in-app key and hold-to-talk button, 60 s stuck-key release.
  - ☐ Global hotkey via `uiohook-napi` (D-003 source 2) deferred: native module and Accessibility permission. The X-Plane command covers PTT while the sim has focus.
  - ☐ Input/output device selection (uses the OS defaults).
- ☑ `OpenAIRealtimeProvider` (WebSocket from main; push-to-talk, no VAD) + `MockAiProvider` (offline, typed input, OS text-to-speech). ToolRouter with read tools only: aircraft state, flight plan, waypoint, airport, frequencies, approaches, controlling facility.
- ☑ Static ATC prompt `atc-v1`. `[RADAR]` and `[FREQ]` system items per turn; no facility on the tuned frequency means no reply.
- ☐ **Slice demo with the real API:** needs the user's OpenAI key. Offline equivalent passes: the mock answers "say altitude" and "how far to FOMAH" through the real tool router, with real navdata and sim data.
- ◐ Proactive transmissions: ControllerTask + half-duplex scheduler (PTT, 1.5 s post-unkey quiet, ATC audio playing, pilot on the facility's frequency, expiry). First policy row implemented: **radar contact lost** (airborne, telemetry stale > 10 s).
  - ☐ Altitude deviation moved to Phase 4: it needs an *assigned* altitude, which only exists once clearances do. The filed cruise altitude is not an ATC assignment.
- ☑ Transcript panel (Comms tab). Usage panel (session/day/month cost, cost per connected hour, tokens, tool calls, unpriced records).
- ☐ Benchmark harness (recorded sessions × models → latency, cost/hour, phraseology accuracy) and post-transmission audit: next.
- ☐ Session rotation seeds a summary (currently rotates at 55 min with a fresh context).

## Phase 4 — Basic IFR ATC
- ☑ **Part 1:** `AtcEngine` (clearance store, validation, phraseology renderer with spoken-form tests), IFR clearance (CRAFT from the filed plan and navdata), squawk allocation, readback evaluation with corrections, altitude assignment, direct-to, `[ATC STATE]` context item, prompt `atc-v2`. Compliance: altitude deviation (moved from Phase 3), squawk mismatch, no-readback prompt. Comms tab shows active clearances. Offline mock handles typed clearance requests and readbacks.
  - Altitudes below the filed cruise are refused: no MEA/MVA data to validate them. Descent comes with approach clearances (Phase 5).
  - Direct-to only to fixes ahead on the cleared route (off-route directs need MEA data).
  - No flight levels yet (≤ 17,900 ft). SIDs are spoken by identifier only.
- ☑ **Part 2:** takeoff clearance (departure tower, runway lined up on or filed, surface wind from the sim) and landing clearance (destination tower, within 15 nm, filed or approach runway). Handoffs as engine ControllerTasks: tower → departure (400 ft AGL + 10 s, clearance departure frequency), facility boundary 10 nm ahead (atc.dat TRACON/center polygons), destination approach inside 30 nm (apt.dat), tower → ground after landing. Check-in reply ("radar contact, altimeter …" from sim QNH) scripted in `[ATC STATE]`; the old facility repeats the handoff. Prompt `atc-v3`.
  - Handoffs only name frequencies navdata ties to a place (D-021). Center sectors usually have none, so a center handoff can be skipped; the reason goes to the dev log.
  - No approach → tower handoff yet (Phase 5, with approach clearances).
- ☑ **Part 3:** airport wind/altimeter from X-Plane's METAR files or the sim surface layer (D-022); clean apt.dat facility names; ATIS/UNICOM not answered; approach frequencies answered within 60 nm (KCLL check).
- ☐ Transcript audit: compare what the model actually said with the clearance slots.
- ☐ Global push-to-talk key (`uiohook-napi`, D-003 source 2).

## Phase 5 — Instrument approaches
- ☐ CIFP leg model (IF/TF/DF/CA/HM…), transitions, restrictions. (Fix-level geometry via `resolveApproach` is enough for part 1; arcs, CF/DF construction still open.)
- ☑ **Part 1 (D-023):** approach clearance from a published start fix on the route ("maintain 3000 until FOMAH, cleared RNAV runway one four approach"), on request (`clear_approach`) or proactively near the filed transition. Approach readbacks. Altitude monitoring off on the procedure. Approach → tower near the FAF (or advisory frequency at non-towered fields). Tower check-in → landing clearance on the approach runway. Missed approach by pilot report or detection: back to approach, published hold noted. Prompt `atc-v4`. Mock full-flight scenario KDWH → FOMAH → RNAV 14 → KGLS (Source tab).
  - ☑ A second approach after a missed one: from the published hold when it is a starting fix, otherwise by vectors (D-025) when MVA charts are imported.
  - ☐ Holding instructions, straight-in/procedure-turn rules, cancel IFR at non-towered fields, circling.
- ☑ Scope the FAA MVA import (D-008): format verified on the real Houston I90 FUS3/FUS5 files.
- ☑ MVA importer (D-024): FAA AIXM 5.1 XML (holes, CRS84 lon/lat, FT/MSL only, a file with any bad sector is refused whole), zod-validated store in `userData/mva/` (survives navdata rebuilds), lookup at a point and along a path (highest of all charts, null where uncovered), map overlay with a chart picker, import/remove panel. Synthetic fixture tests; opt-in check against the real I90 FUS3/FUS5 files (`MVA_DIR`).
- ☑ Vectors to final (D-025): `vectors_to_final` tool, automatic for a filed approach without a transition, and the fallback of `clear_approach` when no published start is ahead. Intercept ≤ 30° joining ≥ 2 nm outside the approach gate; altitude ≥ MVA on the whole path, ≥ FAF altitude, at or below the published glidepath at the join; positioning heading first when needed, the engine turns the aircraft to final by itself; re-vectors when the aircraft moves away from the turn point. Descents below the cleared altitude are allowed down to the MVA on the next 3 minutes.
  - ☐ Heading compliance monitoring (the engine assigns headings but does not yet call "check heading").
  - ☐ Downwind/base vectoring pattern: today a wrong-side aircraft gets one positioning heading and then a base turn of up to ~160°.
  - ☐ Mock sim does not follow ATC headings, so in-app vectors are checked only up to the readback; the full sequence is covered by a unit test that flies the headings.
- ☐ Vectors to final: intercept heading and altitude ≥ MVA, "maintain until established, cleared … approach", heading compliance, re-vector or cancel. Only inside imported MVA coverage. Elsewhere, approach clearance via the published starting fix.

## Phase 6 — Realism and training
- ☐ Multiple voices (per-facility sessions), radio FX (band-pass, static, squelch tail).
- ☐ Weather-aware runway selection. ATIS generation from sim weather (labeled as simulated).
- ☐ Post-flight debrief. Instructor mode.
- ☐ Scenario system. Generated traffic (tracked by the engine only). Emergencies and NORDO.

## Phase 7 — Distribution
- ☐ electron-builder: macOS universal (arm64 + x64) DMG, Windows NSIS. Signing and notarization (D-015).
- ☐ Docs, performance profiling, crash reporting (local only by default).
