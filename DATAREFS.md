# DataRefs

Verification sources:

- **DOC**: X-Plane Web API docs, read 2026-12-02.
- **TXT**: `Resources/plugins/DataRefs.txt` in the installed sim (X-Plane 12.4.4-r2; DataRefs.txt header `2 1210`). Path, type, writability and units were checked by script.
- **TEST**: `tests/integration/installed-datarefs.test.ts` (opt-in via `XPLANE_ROOT`) checks every entry in `src/core/sim/datarefs.ts` against DataRefs.txt, including the type mapping (byte[] → `data`, float[n] → `float_array`). It passes for all 59 entries on 12.4.4.
- **LIVE** (2026-12-02, X-Plane 12.4.4, AeroSphere PA28-161 on autopilot at ~3,870 ft near KDWH): `npm run probe:datarefs` resolved **all 59/59** names and types. The values were cross-checked against each other (see "Live findings"). A 60 s recording is kept as `fixtures/telemetry/xp1244-pa28-cruise-60s.ndjson.gz` and drives `tests/integration/live-fixture.test.ts`.

## Live findings (2026-12-02)

| Topic | Finding |
|---|---|
| WebSocket client | **Do not use Node's global `WebSocket`.** It shares undici's keep-alive pool with `fetch`, so the upgrade request goes out on a connection that already served REST calls, and X-Plane's server (drogon 1.9.13) fails the handshake. We use the `ws` package (separate connection) |
| Push rate | **~7.3–7.7 Hz** observed (p50 gap 129–137 ms, max ~170 ms) with the sim in the background, not the documented 10 Hz. Detectors must be rate-aware. Default staleness 1.5 s is ~10 missed frames |
| Dataref IDs | large integers (e.g. `52624267040`, > 2³¹). Safe as JS numbers. The list response also carries `is_writable` (undocumented) |
| Strings on WS | `data` datarefs arrive **base64** on the WebSocket too (`PA28-161`, `N868U`, `Piper Warrior` decoded correctly) |
| Track | `hpath` **is the true ground track**: 243.5° = `ground_track_true_pilot` 243.5° = atan2(local_vx, −local_vz) 243.3°, with psi 229.5°. DataRefs.txt's "hpath+beta=psi" does not hold |
| Mag variation | `magnetic_variation` = **−1.84 near KDWH, so negative = east** (real ≈ 2°E). It equals `ground_track_mag_pilot − ground_track_true_pilot` exactly. `psi − mag_psi` = 1.64 (0.2° different), so it is used only as a fallback |
| Wind | the `wind_direction_degt`/`wind_speed_kts` arrays are **altitude layers** (`wind_altitude_msl_m[0]` = 0 m, i.e. surface 122°/14 kt). The wind **at the aircraft** is `wind_now_direction_degt`/`wind_now_speed_msc`: 170°/23 kt, matching the wind triangle from TAS/GS/heading/track (169°/26 kt) |
| Engines | `ENGN_running` index 1 reads 0 on a single; trimmed by `acf_num_engines` |
| GPS | with no GPS plan, `gps_nav_id` was empty and distance 0. **With a plan loaded, the AeroSphere Warrior's GPS drives the Laminar datarefs**: `gps_nav_id` = `KDWH`, distance, bearing and `gps_hdef_dots` all live. ATC still never depends on them |
| COM select | `audio_com_selection_man` follows the Warrior's audio panel: 6 → 7 → 6 when switching COM1 → COM2 → COM1 (verified) |
| Pilot vs sim baro | pilot altimeter 30.14 vs sim QNH 29.99 in this session: both are exposed separately, as designed |

| PTT | `sim/operation/intercom_ptt` (bound to Enter) delivered every press and release. Command updates are **not quantized to the ~7.5 Hz dataref push** (a 76 ms tap arrived as two events 76 ms apart). Taps < 250 ms will be discarded by the PTT state machine (OPENAI_INTEGRATION §4). `contact_atc_ptt` opens X-Plane's built-in ATC (D-016) |
| Paused | while paused X-Plane sends **no updates at all** (one snapshot after subscribing, then silence; zulu time frozen). `paused`/`sim_speed` change first, so the silence is correctly read as paused, not stale |
| Nulls | X-Plane sends `null` for non-finite floats (seen on `sim/time/sim_speed_actual`). The adapter treats them as unavailable instead of rejecting the whole update (regression test added) |

| Sim clock | unpaused at 1×: `zulu_time_sec` advanced 19.72 s over 19.73 s wall (`sim_speed_actual` 1.0). In an earlier probe with pause/unpause it advanced ~125 s in 60 s, so **zulu time can jump**. Rule for Phase 2: detectors and the scheduler time things with the monotonic wall clock, gated by `paused`/`sim_speed`. `zulu_time_sec` is used only as the heartbeat and for display |

Still to verify live: reconnect across a sim restart while the app is running.

The code catalogue (`src/core/sim/datarefs.ts`) is the source of truth; this document explains it.

The "W" column in DataRefs.txt says whether a dataref is writable. The app never writes.

## Required (telemetry is invalid without these)

| Key | DataRef | Type | Units (TXT) | Normalization |
|---|---|---|---|---|
| position.latDeg | `sim/flightmodel/position/latitude` | double | degrees | — |
| position.lonDeg | `sim/flightmodel/position/longitude` | double | degrees | — |
| position.altMslTrueFt | `sim/flightmodel/position/elevation` | double | meters MSL | × 3.28084 |
| position.altAglFt | `sim/flightmodel/position/y_agl` | float | meters | × 3.28084 |
| position.altIndicatedFt | `sim/cockpit2/gauges/indicators/altitude_ft_pilot` | float | feet | — |
| position.altPressureFt | `sim/flightmodel2/position/pressure_altitude` | double | feet | — |
| position.vsFpm | `sim/flightmodel/position/vh_ind_fpm` | float | fpm | — |
| motion.headingTrueDeg | `sim/flightmodel/position/psi` | float | degrees true | normalize 0–360 |
| motion.headingMagDeg | `sim/flightmodel/position/mag_psi` | float | degrees mag | normalize 0–360 |
| motion.trackTrueDeg | `sim/flightmodel/position/hpath` | float | degrees true | **verified = true ground track**. Unreliable below ~3 kt GS, so hold last value |
| motion.magVarDeg | `sim/flightmodel/position/magnetic_variation` | float | degrees, **negative = east** (verified) | normalized to east-positive: `magVarDeg = −value`. Fallback: `psi − mag_psi` |
| motion.gsKt | `sim/flightmodel/position/groundspeed` | float | m/s | × 1.943844 |
| motion.iasKt | `sim/flightmodel/position/indicated_airspeed` | float | kias | — |
| motion.tasKt | `sim/flightmodel/position/true_airspeed` | float | m/s | × 1.943844 |
| state.onGround | `sim/flightmodel/failures/onground_any` | int | bool | — |
| quality.paused | `sim/time/paused` | int | bool | — |
| quality.simSpeed | `sim/time/sim_speed` | int | ratio | — |
| t.simZuluSec (heartbeat) | `sim/time/zulu_time_sec` | float | s since midnight | required: guarantees one update per frame while running, so staleness can be detected |

## Strongly desired

| Key | DataRef | Type | Units | Notes |
|---|---|---|---|---|
| attitude.pitchDeg | `sim/flightmodel/position/theta` | float | deg | |
| attitude.rollDeg | `sim/flightmodel/position/phi` | float | deg | |
| attitude.slipDeg | `sim/flightmodel/position/beta` | float | deg | |
| state.gearDownRatio | `sim/flightmodel2/gear/deploy_ratio` | float[10] | ratio | index 0..2. Fixed gear reads 1 |
| state.wheelsOnGround | `sim/flightmodel2/gear/on_ground` | int[10] | bool | cross-check onground_any |
| state.enginesRunning | `sim/flightmodel/engine/ENGN_running` | int[16] | bool | subscribe [0..3], trim to `sim/aircraft/engine/acf_num_engines` |
| radios.com1.activeKhz | `sim/cockpit2/radios/actuators/com1_frequency_hz_833` | int | kHz | e.g. 118400. 8.33 kHz aware |
| radios.com1.standbyKhz | `sim/cockpit2/radios/actuators/com1_standby_frequency_hz_833` | int | kHz | |
| radios.com2.activeKhz | `sim/cockpit2/radios/actuators/com2_frequency_hz_833` | int | kHz | |
| radios.com2.standbyKhz | `sim/cockpit2/radios/actuators/com2_standby_frequency_hz_833` | int | kHz | |
| radios.com1.powered / com2.powered | `sim/cockpit2/radios/actuators/com1_power`, `com2_power` | int | bool | |
| radios.txSelect | `sim/cockpit2/radios/actuators/audio_com_selection_man` | int | enum 6=com1, 7=com2 | live: 6 on the Warrior. COM2 switch untested |
| radios.nav1Khz | `sim/cockpit2/radios/actuators/nav1_frequency_hz` | int | **10 kHz** | × 10 → kHz (e.g. 11030 → 110300) |
| radios.nav2Khz | `sim/cockpit2/radios/actuators/nav2_frequency_hz` | int | 10 kHz | × 10 |
| radios.xpdr.code | `sim/cockpit2/radios/actuators/transponder_code` | int | code | decimal int of the octal digits (e.g. 4521). Zero-pad to 4 |
| radios.xpdr.mode | `sim/cockpit2/radios/actuators/transponder_mode` | int | enum | 0 off, 1 stby, 2 on, 3 alt, 4 test, 5 GND, 6 TA, 7 TA/RA |
| radios.altimeterInHg | `sim/cockpit2/gauges/actuators/barometer_setting_in_hg_pilot` | float | inHg | |
| aircraft.icaoType | `sim/aircraft/view/acf_ICAO` | byte[40] | string | base64 → UTF-8, trim NULs. Warrior reads `PA28-161` (from .acf) |
| aircraft.tailNumber | `sim/aircraft/view/acf_tailnum` | byte[40] | string | Warrior default `N868U`. **Callsign comes from the flight plan, not this** |
| aircraft.uiName | `sim/aircraft/view/acf_ui_name` | byte[250] | string | |
| t.simLocalDateDays | `sim/time/local_date_days` | int | days | |
| quality.groundSpeedMultiplier | `sim/time/ground_speed` | int | ratio | |

## Navigation and autopilot (aircraft-dependent; may be null)

| Key | DataRef | Type | Units | Notes |
|---|---|---|---|---|
| nav.hsiSource | `sim/cockpit2/radios/actuators/HSI_source_select_pilot` | int | 0 nav1, 1 nav2, 2 gps1, 3 gps2 | |
| nav.gps.activeWaypointId | `sim/cockpit2/radios/indicators/gps_nav_id` | byte[150] | string | depends on the aircraft's GPS driving the Laminar GPS |
| nav.gps.distNm | `sim/cockpit2/radios/indicators/gps_dme_distance_nm` | float | nm | |
| nav.gps.bearingMagDeg | `sim/cockpit2/radios/indicators/gps_bearing_deg_mag` | float | deg mag | |
| nav.gps.xtkDots | `sim/cockpit2/radios/indicators/gps_hdef_dots_pilot` | float | dots | |
| nav.cdiDots | `sim/cockpit2/radios/indicators/hsi_hdef_dots_pilot` | float | dots | |
| nav.gsDots | `sim/cockpit2/radios/indicators/hsi_vdef_dots_pilot` | float | dots | |
| nav.obsMagDeg | `sim/cockpit2/radios/actuators/hsi_obs_deg_mag_pilot` | float | deg mag | used as the desired track proxy when HSI source is GPS (**VERIFY**) |
| nav.autopilot.engaged | `sim/cockpit2/autopilot/autopilot_on` | int | bool | |
| nav.autopilot.lateralMode | `sim/cockpit2/autopilot/heading_mode` | int | enum | see TXT for enum |
| nav.autopilot.verticalMode | `sim/cockpit2/autopilot/altitude_mode` | int | enum | |
| nav.autopilot.selectedAltFt | `sim/cockpit2/autopilot/altitude_dial_ft` | float | ft | |
| nav.autopilot.approachStatus | `sim/cockpit2/autopilot/approach_status` | int | 0/1/2 | |
| nav.autopilot.gsStatus | `sim/cockpit2/autopilot/glideslope_status` | int | 0/1/2 | |

**The ATC engine does not depend on any of these.** Route conformance, XTK,
waypoint crossings and FAF crossings are computed geometrically from position
against the cleared route in NavDataService. Avionics datarefs are used for
display and debrief only (e.g. "GPS was sequencing a different waypoint than
cleared").

## Environment

| Key | DataRef | Type | Units | Notes |
|---|---|---|---|---|
| environment.windDirTrueDeg | `sim/weather/aircraft/wind_now_direction_degt` | float | deg true (from) | effective wind at the aircraft (verified against the wind triangle) |
| environment.windKt | `sim/weather/aircraft/wind_now_speed_msc` | float | m/s | × 1.943844 |
| environment.surfaceWindDirTrueDeg | `sim/weather/aircraft/wind_direction_degt[0]` | float_array | deg true (from) | layer 0 = surface (0 m MSL, verified live). Tower wind fallback when no verified METAR (D-022) |
| environment.surfaceWindKt | `sim/weather/aircraft/wind_speed_kts[0]` | float_array | kt | layer 0 |
| environment.visibilitySm | `sim/weather/aircraft/visibility_reported_sm` | float | sm | |
| environment.oatC | `sim/weather/aircraft/temperature_ambient_deg_c` | float | °C | |
| environment.qnhInHg | `sim/weather/aircraft/qnh_pas` | float | Pa | ÷ 3386.389. ATC-reported altimeter |

Rejected or deprecated: `sim/weather/barometer_sealevel_inhg` (marked
REPLACED). `sim/weather/aircraft/wind_direction_degt` / `wind_speed_kts` as the wind *at the aircraft* (they are layer arrays; only layer 0 is used, as surface wind). `sim/weather/aircraft/wind_speed_msc` and
`sim/cockpit2/gauges/indicators/pressure_altitude_ft_pilot` do not exist in
12.4.4.

## Commands (subscribed, never activated)

| Purpose | Command | Notes |
|---|---|---|
| **Recommended PTT** | `sim/operation/intercom_ptt` | the user binds a yoke button or key in X-Plane. We subscribe with `command_subscribe_is_active` for press/release |
| Legacy PTT (avoid) | `sim/operation/contact_atc_ptt` | **verified live: opens X-Plane's built-in ATC even with ATC off** (D-016). Still subscribed so an existing binding works |

The push latency of command updates is not documented. The Phase 1 probe
measures it.

## Probe procedure (Phase 1)

1. `GET /api/capabilities`. Require v2+ (v3 preferred).
2. For each spec: `GET /api/v3/datarefs?filter[name]=<name>&fields=id,name,value_type`. Record found or missing and check `value_type` against the expected type.
3. Subscribe to all found refs. Capture 30 s. Write per-key min/max/rate and the first value to `probe-report.json`.
4. Repeat with each aircraft of interest (start with the AeroSphere PiperWarrior and the Laminar C172).
