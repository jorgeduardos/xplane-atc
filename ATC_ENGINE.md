# ATC Engine

The ATC engine is the deterministic authority for **what ATC knows, what ATC
has assigned, and when ATC needs to speak**. The language model is a voice and
an interpreter on top of it. It cannot change session state except through
validated tool calls, and it cannot say anything operationally meaningful that
the engine has not recorded (see §6).

Phraseology and procedure references: FAA Order JO 7110.65 (current edition),
AIM chapter 4–5, Pilot/Controller Glossary. Specific paragraph citations will be
attached to each phraseology template as it is written. This document does not
invent them.

## 1. Core types

```ts
export type FacilityRole = 'atis' | 'delivery' | 'ground' | 'tower' | 'departure' | 'approach' | 'center';

export interface Facility {
  id: string;                     // 'KDWH_TWR', 'KIAH_TRACON', 'KZHU_CTR'
  role: FacilityRole;
  spokenName: string;             // 'Hooks Tower', 'Houston Approach', 'Houston Center'
  frequenciesKhz: number[];
  airspace?: { polygons: GeoPolygon[]; floorFt: number; ceilingFt: number }[];
  airport?: string;               // ICAO for del/gnd/twr/atis
  source: DataSource;             // 'xp:atc.dat' | 'xp:apt.dat' | 'faa:nasr' …
}

export interface Assignment {
  id: string;
  kind: 'altitude' | 'heading' | 'speed' | 'route' | 'direct' | 'runway' | 'squawk'
      | 'frequency' | 'approach' | 'hold' | 'takeoff' | 'landing' | 'missed' | 'ifr_clearance';
  value: AssignmentValue;         // discriminated by kind (e.g. { altFt: 3000, type: 'maintain' })
  issuedBy: string;               // Facility.id
  issuedAt: number;
  supersedes?: string[];          // assignment ids replaced by this one
  status: 'proposed' | 'validated' | 'transmitted' | 'read_back_ok' | 'read_back_incorrect'
        | 'complied' | 'deviating' | 'superseded' | 'cancelled';
  readback?: ReadbackEvaluation;
}

export interface Clearance {
  id: string;
  assignments: Assignment[];      // one transmission may carry several
  phraseology: PhraseologyPlan;   // canonical text with typed slots (§6)
  validation: ValidationResult;
}
```

There are four separate state stores, never merged:

- **FiledPlan**: what the pilot filed. Immutable during flight except for refiling.
- **ClearedRoute**: what ATC cleared. Changed only by validated route, direct or approach assignments.
- **AircraftNavState**: what the GPS and autopilot are doing, from telemetry. Read-only.
- **ActiveAssignments**: current altitude, heading, speed, frequency, squawk and approach state.

A ClearedRoute change never writes to the simulator.

## 2. Clearance lifecycle

```
trigger ──► context ──► data ──► propose ──► validate ──► record ──► transmit ──► readback ──► evaluate ──► monitor
(event or    (owning     (navdata,  (engine      (rules,     (store,     (AI voices    (pilot      (compare     (compliance
 pilot        facility,   telemetry, template or  navdata,    status=     canonical     audio →     structured   detectors)
 request)     phase)      plan)      AI proposal) phase)      validated)  phrase)       AI parse)   slots)
```

Two ways a clearance gets proposed:

1. **Engine-initiated** (most proactive calls). Handoffs, approach clearances
   at the right geometry, altitude corrections, squawk assignment. The engine
   builds the Clearance and asks the AI to speak it.
2. **AI-initiated** (pilot requests such as "request direct FOMAH" or "request
   higher"). The model calls `validate_proposed_clearance`, then
   `issue_clearance`. Validation failure returns the reason, and the model
   answers with a realistic response such as "unable, …" or "stand by".

## 3. Validation rules (initial set)

Every proposal is checked against:

| Rule | Example failure |
|---|---|
| Identifier exists in installed navdata and the cycle matches | `FOMAH` unknown, so the proposal is rejected |
| Procedure exists for the airport and runway, and the transition belongs to it | "RNAV 14 via BOBLE" OK, "via SWANE" (FAF, not a transition) rejected |
| Altitude ≥ published minimum for the segment or transition being cleared; ≥ MEA for an airway segment; ≤ the facility ceiling | Clearing 2,000 ft to FOMAH when the transition says +3,000 |
| Altitude direction rules are **not** enforced for ATC-assigned altitudes, but a warning is shown for filed cruise | |
| Heading assignments allowed only if **vectoring is enabled** (see §8) | "fly heading 090" while vectoring is disabled is rejected, so the model must use a route or procedure clearance |
| Frequency belongs to the target facility in navdata | Handoff to 119.7 while the departure facility's frequencies don't include it |
| Squawk is 4 octal digits and not 7500/7600/7700 unless the scenario calls for it | `8123` |
| Phase-appropriate: takeoff clearance only when lined up or holding short at the cleared runway; landing clearance only from tower | Landing clearance from Approach |
| Telemetry fresh (not stale or paused) for any position-dependent instruction | Approach clearance during telemetry loss |
| Not redundant: same kind and value not already active (unless it is a correction) | Re-issuing "maintain 3,000" every minute |

## 4. Readback evaluation

The model hears the readback and calls `record_pilot_readback` with
structured slots (`{altitudeFt, headingDeg, squawk, frequencyKhz, runway,
approach, holdShort, callsign}`) plus the transcript. The engine compares those
slots with the transmitted Clearance:

- **Required items** per FAA/AIM practice: altitudes, headings, squawk, frequency, runway assignments including hold-short, approach clearance, and the callsign.
- Results: `correct | incorrect(field, heard, expected) | incomplete(missing) | no_readback(timeout)`.
- **Incorrect** → engine queues a correction (§6), e.g. "N634, negative, climb and maintain three thousand". No instructional tone in normal mode.
- **No readback** after 8 s (configurable) → one prompt ("N634, how do you read?"), then a debrief entry.
- The pilot's transcript (Realtime input transcription) is stored alongside, so the debrief can show what was said. The comparison uses the structured slots, not fuzzy text matching. A secondary heuristic number extractor over the transcript flags disagreements between the model's slots and the transcript for review in the dev panel.

## 5. Compliance monitoring and geometry

Detectors (pure functions, 10 Hz):

| Detector | Default thresholds |
|---|---|
| Altitude reached | within ±100 ft of assigned for 5 s |
| Altitude deviation | > 200 ft from assigned after reaching it (enter), back < 100 ft (exit), dwell 5 s, cooldown 60 s. Matches the 7110.65 Mode C validation tolerance of ±300 ft as the **controller-visible** threshold for ATC calls. The 200 ft value is a debrief-only metric. Both configurable |
| Heading deviation | > 15° from assigned for 10 s after turn completion is expected (turn time computed at standard rate) |
| Route deviation | XTK > 1.0 nm en route, > 0.3 nm on approach transition (RNAV), dwell 15 s |
| Waypoint approaching | ETA ≤ N s (configurable per use) or distance ≤ turn anticipation distance |
| Waypoint crossed | along-track distance to fix changes sign relative to the leg's outbound bisector (not a closest-approach test) |
| FAF crossed | as above, using the FAF from the selected approach in CIFP |
| Course intercept | \|track − course\| < 10° and XTK < 0.3 nm, sustained 10 s |
| Missed approach | see the ARCHITECTURE §6 FSM |
| Frequency changed | COM tx radio active frequency differs from the previous stable value for 1.5 s (debounce for knob spinning) |
| Squawk mismatch | code ≠ assigned for 10 s after the readback window |

Geo library (`src/core/geo`): WGS-84 great-circle (Vincenty for distance,
spherical for bearing), along-track and cross-track, intercept heading for a
desired course with an intercept angle, wind triangle (WCA and GS),
turn radius and lead distance from TAS and bank, ETA, descent planning
(3° default and fpnm), point-in-polygon (lat/lon, antimeridian-safe), and
magnetic conversions using **sim magvar at the aircraft** (WMM later for
off-aircraft points, or the declination in navdata VOR records).

## 6. Transmission scheduler and phraseology contract

```ts
interface ControllerTask {
  id: string;
  facilityId: string;
  priority: EventPriority;          // safety first
  reason: FlightEventType | 'pilot_request' | 'correction' | 'readback_prompt';
  phraseology?: PhraseologyPlan;    // when engine-authored
  context: CompactContext;          // ≤ ~400 tokens
  expiresAt: number;                // drop if no longer relevant (e.g. FAF passed)
  expectReadback: boolean;
}

interface PhraseologyPlan {
  // canonical, slot-typed text; the renderer turns slots into spoken form
  template: string;                 // '{callsign}, climb and maintain {alt}.'
  slots: Record<string, Slot>;      // { alt: { kind: 'altitude', ft: 3000 } }
}
```

Spoken-form rules live in code with unit tests (FAA number pronunciation:
"three thousand", "one zero thousand", "flight level one eight zero", "heading
zero niner zero", "one one niner point seven", "squawk four five two one",
callsign abbreviation only after ATC abbreviates first). The model receives the
rendered text plus permission to adjust only filler, never slot values.

The scheduler is half-duplex and does not transmit:

- while PTT is held,
- within 1.5 s after the pilot unkeys (gives the model time to respond to the pilot first),
- while another ATC transmission is playing,
- when the pilot's COM tx frequency is not the facility's frequency (except a `blocked`/"on frequency?" scenario).

It drops expired tasks and coalesces tasks that combine naturally (e.g. a
handoff plus an altimeter setting).

**Post-transmission audit.** The ATC output transcript is parsed for
altitudes, headings, frequencies, squawks and runways and compared with the
PhraseologyPlan slots. Any mismatch:

1. is logged in the dev panel and debrief as an AI error,
2. if it changed an operational value, triggers an engine correction such as "correction, climb and maintain three thousand",
3. counts toward the model-quality benchmark.

## 7. Facility routing and navdata validation

- **Owning facility at a point** = the smallest-volume `atc.dat` polygon containing (lat, lon, altitude) with the matching role for the phase. Airport facilities (del/gnd/twr/atis) come from apt.dat 1050–1056 rows for the relevant airport, cross-checked with atc.dat.
- **Frequency routing**: when the pilot tunes a frequency, the engine resolves `freq → facility candidates` within a range (40 nm for terminal, 250 nm for center) and routes PTT audio to that controller's context. Unknown frequency: no response (realistic silence), plus a dev-panel note.
- **Do not assume the nearest airport owns approach.** Example from the installed data: KDWH tower and ground come from apt.dat, while departure and approach ownership at KDWH's position comes from atc.dat (`KIAH` TRACON "HOUSTON", Class B, 0–10,000 ft polygon). apt.dat lists APP/DEP 119.70 for KDWH, so the engine checks that frequency against the TRACON's list and flags a discrepancy if absent.
- `atc.dat` frequencies are stored in 10 kHz units (e.g. `12667` = 126.67, which may mean 126.675 on 25 kHz spacing). Normalization maps to the nearest valid 25 kHz or 8.33 kHz channel. **VERIFY** against the X-Plane ATC file spec.

### Test scenario validation (installed data, AIRAC 2406)

| Item | Result | Source |
|---|---|---|
| KDWH exists, elev 152 ft, transition alt 18,000 | ✅ | earth_aptmeta.dat, CIFP |
| KDWH RW17R threshold | ✅ N30°04'14.04" W095°33'15.88", elev 152, displaced 1,007 ft | CIFP RWY |
| KDWH RW17R runway end (physical) | ✅ 30.0733140, −95.5548140, displaced threshold 307 m, 172.8°T | apt.dat row 100 |
| KDWH ATC ownership | ≤1,999 ft: HOOKS twr (118.4/127.4); above: HOUSTON tracon (incl. 119.7). Class D HOOKS MEML | atc.dat, airspace.txt |
| KDWH freqs | ATIS 128.375, CD 119.45, GND 121.8, TWR 118.4 / 127.4, APP/DEP 119.7 | apt.dat |
| KGLS exists, elev 6 ft | ✅ ARINC 6 ft; **apt.dat header says 0 ft** (scenery). Both kept; ATC uses ARINC (`navMeta`) | earth_aptmeta.dat vs apt.dat |
| KGLS RNAV (GPS) RWY 14 (`R14`) | ✅ | CIFP KGLS.dat |
| FOMAH is an IAF for R14 | ✅ transition `FOMAH`: FOMAH (IAF) → UCENU (IF), at or above 3,000 | CIFP APPCH |
| Other transition | `BOBLE` → UCENU | CIFP |
| Final segment | UCENU (IF, +3,000) → SWANE (FAF, +1,800) → RW14 (MAP, TCH 58 ft) | CIFP |
| Missed approach | climb to +1,200, direct DELVE, +3,000, hold at DELVE (R turns, 271° inbound) | CIFP |
| FOMAH position | 29.324111, −95.166422 | earth_fix.dat |

All rows above (except KGLS freqs) are asserted automatically by `tests/integration/installed-navdata.test.ts` when `XPLANE_ROOT` is set. **Airport elevation and transition altitude:** use `navMeta` (earth_aptmeta.dat, the same ARINC source and cycle as the GPS) when present, and fall back to apt.dat labeled as scenery. Note that apt.dat runway ends are **physical** ends and CIFP RWY records are **landing thresholds**: use the CIFP point for approach geometry and the apt.dat end plus displacement for takeoff position.
| KGLS freqs | ASOS 123.95, CD 135.35, GND 118.625, TWR 120.575, Houston APP/DEP 134.45 | apt.dat |
| Cruise 3,000 ft | consistent with transition minimum. MEA and MVA not validated | — |

These values are fixture **expectations** for tests that run against the
installed data. They are not hardcoded into the engine.

## 8. Radar vectoring policy

Vectoring (heading assignments for navigation) is **disabled by default**.
Implemented for vectors to final (D-025) with condition 1 below. It is enabled only when one of these is true:

1. **Verified MVA/MIA data** for the sector has been imported (FAA publishes
   MVA charts. Importer TBD, see DECISIONS D-008). Assigned altitude ≥ MVA for
   every sector the projected path crosses within the next 3 minutes.
2. A **simulator-only training scenario** explicitly defines a vectoring area
   and minimum altitude, and the UI labels it as such.

The following are never used as MVA substitutes: published segment altitudes,
OROCA/MORA, MSA, or "terrain + N ft". Without vectoring the engine uses
published transitions ("cleared direct FOMAH, cross FOMAH at or above three
thousand, cleared RNAV runway one four approach"), plus departure headings
that are part of a published or tower-assigned departure, flagged *training
assumption* when not backed by data.

## 9. Proactive transmission policy (event → speak?)

| Event (phase) | Speaks? | Who | Content |
|---|---|---|---|
| airborne (IFR, towered) | after 400 ft AGL + 10 s | Tower | handoff to departure |
| radio.com.changed to the expected next facility | on first check-in from the pilot (pilot speaks first, realistic) | new facility | radar contact, altimeter, assignment |
| altitude.reached (assigned) | no | — | — |
| altitude.deviation (±300 ft) | yes, once per cooldown | owning | "check altitude, …" with assigned altitude |
| xpdr.code.mismatch | yes | owning | "reset transponder, squawk …" |
| facility.boundary.approaching (10 nm) | yes | current | handoff |
| tod.approaching (computed for the destination approach) | yes | center/approach | descent and expectation of the approach |
| iaf.approaching (8–12 nm, cleared direct) | if approach not yet cleared | approach | approach clearance |
| faf.crossed (approach) | yes, if tower not yet contacted | approach | "contact tower …" (typically issued before the FAF; configurable) |
| missed_approach.initiated | yes | tower → approach | acknowledge, published missed or alternate instructions |
| landed | after rollout < 30 kt | tower | exit and contact ground |
| telemetry.stale > 10 s airborne | yes, once | owning | radar contact lost |

All other events are recorded without a transmission. Every "yes" goes
through `ControllerTask` → scheduler → AI, so it costs one AI response, and
the table is the main cost-control lever.

## 10. Instructor mode and debrief

Normal mode: in-character only. **Instructor mode** (opt-in) adds a separate
voice and channel (not on the ATC frequency) for coaching. **Debrief**
is generated after the session from the recorded event log:
`measured` items (deviation magnitudes and durations, readback mismatches,
missed calls, frequency and squawk errors, timings) are computed
deterministically, and an AI narrative (text model, not Realtime) is added
and labeled "AI-generated assessment".
