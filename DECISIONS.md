# Decisions

ADR-lite log. Status: **Accepted** (proceeding), **Proposed** (default chosen,
awaiting owner confirmation), **Open** (needs owner input before the relevant phase).

---

### D-001 Stack: Electron + Svelte 5 + TypeScript strict + Tailwind + Vite (electron-vite) — Accepted
Kept as specified. `electron-vite` gives one Vite config for main, preload and
renderer with HMR. Alternative considered: Tauri (smaller binaries). Rejected
because the core needs Node (ws, SQLite, native PTT hook) and the team stack is TS.

### D-002 SQLite driver: `node:sqlite` (built in) — Accepted (2026-12-02, revised)
Originally `better-sqlite3`. Switched during Phase 2 after verifying that `node:sqlite`
(`DatabaseSync`) works in **both** Node 24 (Vitest) and Electron 45's bundled Node, with
R-tree and FTS5 compiled in.
- **For:** no native module, so there is no `electron-rebuild` and no ABI mismatch between
  the Node test runtime and Electron. electron-builder doesn't need `install-app-deps`, and
  cross-building the Windows package from a Mac is simpler. The API is synchronous like better-sqlite3.
- **Against:** Node still labels it *release candidate*, and it emits an
  ExperimentalWarning on first use. It is somewhat slower than better-sqlite3 for bulk
  inserts, and it has fewer conveniences (no `.transaction()` helper; we use `tx()` in `core/navdata/db.ts`).
- **Measured:** a full import of the installed AIRAC 2406 data takes about 7 s and produces a 100 MB DB.
  Re-import is skipped when the files are unchanged (size + mtime fingerprint).
- **Revert path:** only `core/navdata/db.ts`, `importer.ts` and `repository.ts` touch the driver.
  Switching back to better-sqlite3 is a mechanical change if Node removes or changes the API.

### D-003 Push-to-talk input — Accepted (2026-12-02)
Three sources feed one PTT state machine (any source down = keyed):
1. **X-Plane command subscription** (`sim/operation/intercom_ptt`) for yoke and joystick buttons, or a keyboard key bound inside X-Plane. No native code, and it works while X-Plane has focus, which is the common case. `contact_atc_ptt` is **not** recommended: verified live (2026-12-02) that X-Plane's built-in ATC still opens when it is pressed, even with X-Plane ATC turned off. The app still listens to both, so an existing binding keeps working. Push latency to be measured.
2. **Global keyboard key** via `uiohook-napi` (native, supports key-up). macOS requires the Accessibility permission. Electron `globalShortcut` is rejected because it has no key-up event.
3. **In-app** key and Gamepad API when the app window has focus.

### D-004 Navdata authority: the user's installed X-Plane data — Accepted
Read in place from the user's X-Plane folder (Custom Data overrides default).
Never bundled or redistributed (Navigraph/Jeppesen license). The procedures
then match what the in-sim GPS flies.

### D-005 FAA data role: cross-check and enrichment only — Accepted (2026-12-02)
FAA CIFP and NASR are public domain and may be downloaded by the app. They are
used to (a) report differences against the sim cycle, and (b) add
facility-to-frequency associations. They never silently replace sim procedures.
Mixing is only allowed per-airport by an explicit user action, with a visible banner.

### D-006 Navdata currency — Accepted (2026-12-02): option (a), installed data; Navigraph optional later
Installed data is AIRAC **2406** (mid-2024). Options: (a) accept it for
training (procedures may differ from current charts); (b) the user subscribes
to Navigraph or similar to update `Custom Data`; (c) the app offers FAA-CIFP-only
mode for US airports, where the in-sim GPS could disagree. Recommendation: (a)
now, (b) when convenient. The app supports all three by design.

### D-007 Facility ownership from X-Plane `atc.dat` — Accepted
X-Plane ships ATC facility polygons with altitude bands, roles and frequencies.
That is the best locally available source for "who owns this airspace", and it
is cross-checked with apt.dat and NASR.

### D-008 Radar vectoring — Accepted (disabled until MVA data is imported); scoped 2026-12-03
Vectoring for navigation needs verified MVA data. Training scenarios may define
explicit sim-only vectoring areas, labeled as such.

**FAA MVA data, scoped from real files** (Houston TRACON `I90_MVA_FUS3.xml` and
`I90_MVA_FUS5.xml`, downloaded by the user from the FAA MVA/MIA page on 2026-12-03):
- AIXM 5.1 `AIXMBasicMessage`. One `aixm:Airspace` per sector: `name` is the sector letter (A–Z, AA…), `minimumLimit uom="FT"`, `minimumLimitReference` `MSL`. There is no upper limit.
- Geometry: one `gml:PolygonPatch` per sector, with an exterior ring and 0–12 interior rings (holes, filled by other sectors). Coordinates are `posList` in **lon lat** order (CRS84). Rings are closed. Up to about 2,700 vertices per sector.
- Coverage: on a 3 nm grid within 60 nm of the TRACON center, both files tile completely: no gaps, no overlaps. Every KDWH→KGLS point falls in exactly one sector.
- **No effective date in the file.** `validTime` begins `1980-01-01` (a placeholder), and `description` carries only a version (`I90_MVA_FUS3_2025_v1`). Currency must come from the FAA listing, entered or confirmed by the user at import.
- **FUS3 and FUS5 differ.** FOMAH is 1,700 ft in FUS3 and 3,000 ft in FUS5 (sector S). That is consistent with FUS3/FUS5 being the 3 nm and 5 nm separation charts, but the file doesn't say so and it isn't verified.
- Not for navigation (FAA). Read in place and never modified or redistributed (certification is void if modified).

**Design:**
1. The user imports the FAA MVA XML files they choose, into a navdata table with source file, version and import time.
2. The engine uses the **higher of all imported charts** for a facility at each point, until there's a verified rule for when FUS3 applies.
3. Vectors only where every sector the projected path crosses within 3 minutes has data, at or above its MVA. Elsewhere ATC falls back to clearances via the published approach starting fix.
4. A warning when the import is older than a user-set age, since the FAA has no fixed update cycle.
### D-009 Realtime transport: WebSocket in main process — Accepted
See OPENAI_INTEGRATION §1.

### D-010 Default economy model: `gpt-realtime-2.1-mini` — Accepted (2026-12-02), still subject to benchmark
To be confirmed by the Phase 3 benchmark. Estimated about $0.30/h economy.

### D-011 Simulator writes — Accepted (none in v1)
The adapter is read-only and enforced by test. A later opt-in "start flight on
runway" through `POST /api/v3/flight` would be a separate, clearly labeled module.

### D-012 Callsign source: flight plan, not `acf_tailnum` — Accepted
The Warrior model reports `N868U`. The test plan uses `N31634`.

### D-013 Credential storage: Electron `safeStorage` — Accepted
`keytar` is archived. `safeStorage` uses Keychain on macOS and DPAPI on Windows.

### D-014 Pilot transcription — Accepted (enabled)
Needed for the comms transcript and debrief. Small extra cost (Realtime input transcription).

### D-015 Distribution scope — Accepted (2026-12-02): **personal use**
No signing/notarization required initially (unsigned local builds); FAA data downloaded at runtime, nothing redistributed. Revisit before any public release.

Original question:
Personal use vs public distribution affects code signing (Apple Developer ID,
Windows code-signing cert), notarization, data licensing review, and whether
FAA data is downloaded at runtime or bundled.

### D-016 X-Plane built-in ATC coexistence — Accepted (2026-12-02): X-Plane ATC off + PTT on `intercom_ptt`
The user keeps X-Plane's ATC off. **Verified live:** pressing a key bound to
`sim/operation/contact_atc_ptt` still opens X-Plane's built-in ATC, so that command
cannot be shared. Push-to-talk is bound to `sim/operation/intercom_ptt` instead
(X-Plane Settings → Keyboard or Joystick). Phase 3 setup should detect an existing
`contact_atc_ptt` binding and advise rebinding.

### D-017 Navdata parsing validates by hand, not with zod — Accepted (2026-12-02)
CLAUDE.md rule 6 calls for zod at every boundary. The X-Plane navdata files are about
2 M fixed-format lines, and per-row zod parsing would multiply import time for no extra safety.
Each parser instead checks every field it uses (numeric parse, range, required identifiers)
and **counts** rejects. Counts are stored per dataset in `datasets.rejected` and shown to the user. A
malformed line is dropped, never guessed. Data that crosses IPC or reaches the AI goes through
zod as usual. Hand validation stays confined to `src/core/navdata/parsers`.


### D-018 Offline map: MapLibre, no tiles, no glyph server — Accepted (2026-12-03)
The map uses MapLibre GL (BSD-3-Clause). Its CSP build runs the worker from `'self'`, so
the renderer CSP is unchanged. The style has only a background layer: **no basemap tiles and
no network requests.** Everything drawn comes from the installed navdata, queried per
viewport over IPC (`map:features`, bbox validated with zod and capped at 30°×40°, thinned by
zoom in `src/core/map/features.ts`). Text labels are DOM markers because MapLibre symbol text
needs glyph PBFs, which would mean fetching or bundling font files. Airspace shown: classes
B, C and D from the OpenAir data. Coastlines/terrain are deliberately absent; a bundled
open basemap (e.g. Natural Earth) can be added later if wanted.

### D-019 Phase 3 AI wiring choices — Accepted (2026-12-03)
- **Context as system items.** `[RADAR]`, `[FREQ]` and `[CONTROLLER TASK]` are `role: "system"` conversation items (verified allowed, `input_text` only), placed before the pilot's audio. The history stays append-only and the session `instructions` never change mid-session (cache-friendly).
- **Stale telemetry ages in.** The last frame stays in memory when the sim stops sending, so AI context and tools mark it stale once it is older than `staleAfterMs` (`agedTelemetry`), on top of TelemetryService's own stale check (CLAUDE.md rule 9).
- **Gate inside the provider.** `BudgetGuard` is injected into `OpenAIRealtimeProvider` and checked at PTT down, before every `response.create` (one code path) and for controller tasks. A blocked PTT sends no audio.
- **Runaway guard.** At most 3 tool→response rounds per turn. Tool output is capped at 6,000 characters, arguments at 2,000.
- **Unpriced model = refuse.** The OpenAI provider won't start for a model missing from `pricing.json` (no unmetered spend).
- **Mic only when connected** to OpenAI. Permissions: only `media` (audio) for our own renderer; everything else denied.

### D-020 Phase 4 ATC engine choices — Accepted (2026-12-03)
- **Specific tools instead of a generic `issue_clearance`:** `issue_ifr_clearance` (no args: the engine builds everything from the plan and navdata), `assign_altitude`, `clear_direct`, `record_pilot_readback`, and the read tool `get_active_clearances`. A rejected proposal returns its reasons and tells the model to say "unable". This replaces the separate `validate_proposed_clearance` dry run. Narrow schemas give the model less to get wrong, and a rejection is already a dry run.
- **Initial altitude (training assumption):** the filed cruise, capped at the ceiling of the atc.dat TRACON polygon over the departure airport, with "expect <cruise> one zero minutes after departure" when capped. Real facilities publish their own initial altitudes (SIDs, letters of agreement), and the installed data doesn't include them.
- **Altitude floor:** no assignment below min(filed cruise, initial clearance altitude). ATC_ENGINE §8 forbids substitutes for MEA/MVA, so lower altitudes wait for approach clearances.
- **Readback prompt:** "how do you read?" goes out only if the pilot has not transmitted at all within 20 s of a clearance. If the pilot spoke but the model never called `record_pilot_readback`, the clearance stays "transmitted" and no prompt is sent. This avoids false prompts caused by model omissions.
- **Squawk allocation:** random discrete octal codes, first digit 1–6. Never 0000, 1200, 7500, 7600, 7700, 7777, or a code ending in 00.
- **Clearances outlive AI reconnects** (owned by `AiService`, not the socket). They reset when the flight plan changes, or with the reset button.

### D-021 Handoffs and frequency choice — Accepted (2026-12-03)
- **Frequencies only from navdata ties to a place.** atc.dat lists every frequency a facility uses but not which sector each serves (installed data: Houston Center has 55, the Houston TRACON 7). A handoff names:
  - (1) the departure frequency from the clearance (apt.dat DEP or APP/DEP row);
  - (2) the destination's apt.dat approach frequency;
  - (3) for a boundary, the facility's only frequency, or an APP/DEP frequency published by an airport within 40 nm that the facility also lists.
  Otherwise there is no handoff and a note goes to the dev log.
- **The facility key comes from the same rule as "who answers on this frequency"** (`ownerForKhz`), so check-in detection is exact: the pilot is checked in when they transmit on a frequency whose owner is the handoff target.
- **Check-in reply is engine-written** and given to the model in `[ATC STATE]`: "radar contact" only when airborne with fresh telemetry, altimeter from the sim's sea-level pressure.
- **Takeoff/landing clearances** require the tower of that airport on frequency, and a runway that exists in navdata. Wind is given only on the ground (the sim reports wind at the aircraft, which is not surface wind when airborne).
- **Geometry bug fixed** (found by the installed-data test): `pointInPolygon` unwrapped longitudes relative to the test point, so polygons on the far side of the globe could "contain" it (Kunming Center was the owner of 134.45 at Galveston). It now unwraps along the ring's own edges and tests the point at ±360°. This also affected Phase 3's frequency owner and the airspace queries.

### D-022 Airport weather and apt.dat facility names — Accepted (2026-12-03)
- **Tower wind and altimeter** (takeoff, landing, arrival check-in) come from, in order:
  1. The newest METAR in X-Plane's own real-weather download (`Output/real weather/metar-*.txt`, read-only, rechecked once a minute). It is used only when it is under 2 h old and its altimeter is within 0.05 inHg of the sim's QNH. That check confirms the sim is actually flying real weather; with a custom weather preset the report would describe weather the pilot isn't in. METAR winds are true and are converted with the sim's magnetic variation.
  2. Otherwise, the sim's surface wind layer (`wind_direction_degt[0]`/`wind_speed_kts[0]`, layer 0 = 0 m MSL, verified live), and only within 15 nm of the airport.
  3. Otherwise, no wind is given.
- **apt.dat frequency names** are cleaned ("HOUSTON APP/ DEP" → "Houston Approach"). Names without a place ("TWR", "GND/ CLNC DEV") get the airport's atc.dat tower name, else the airport name. Abbreviations come from a survey of the installed apt.dat (APCH, CNTR, GRD, CLD, ARR…); sector numbers are dropped.
- **ATIS/AWOS/UNICOM/CTAF frequencies have no ATC owner.** apt.dat approach/departure frequencies answer within 60 nm (tower/ground/delivery 30 nm), so airports whose approach frequency is not in atc.dat (e.g. KCLL 134.3) are reachable en route.

### D-023 Approach clearances without vectors — Accepted (2026-12-03)
- **Where an approach may start:** only a published fix the aircraft reaches anyway. That means a transition's first fix (IAF) or the final segment's IF on the cleared route ahead, or, after a missed approach, the published missed-approach hold when that hold is also a starting fix. Joining anywhere else needs vectors or an off-route direct, which need MVA/MEA data. The engine refuses and says so.
- **Phraseology:** "maintain <assigned altitude> until <fix>, cleared <approach> approach" (7110.65 4-8-1). The altitude is the one ATC already assigned. A crossing restriction is not invented from the chart. CIFP often has no altitude at the IAF; KGLS FOMAH has none. If the starting fix has a published minimum above the assigned altitude, the engine refuses. Spoken names: "RNAV runway one four", "ILS runway three five", "localizer back course…", "VOR alfa".
- **Altitude monitoring** stops once the starting fix is passed (within 1 nm, passed on the route, or the flight-state approach phases). It also stops during a missed approach, until ATC assigns an altitude or a new approach.
- **Proactive clearance**, once per flight: the filed approach, after the pilot has checked in with a radar facility, within 15 nm of the filed transition fix.
- **Approach → tower** within 3 nm of the FAF or past it, to the destination's apt.dat tower frequency. Without a tower, a CTAF row: "radar service terminated, change to advisory frequency approved". Otherwise no handoff, with a note. The tower's check-in answer is the landing clearance (`clear_to_land`), for the cleared approach's runway.
- **Missed approach:** pilot report (`report_missed_approach`) or the flight-state engine's detection (filed approach only). The approach and landing clearances are cancelled. The tower sends the pilot back to the frequency the approach clearance was issued on. The published hold and altitude go into the notes and `[ATC STATE]`.
- **Found by the full-flight mock run:**
  - apt.dat approach/departure frequencies are one controller per frequency, so they are keyed `radar:<kHz>`. Before, KGLS "HOUSTON APPROACH" and a nearer airport's "HOUSTON APP/DEP" on 134.45 counted as two facilities, and the check-in was missed.
  - The check-in script lasts for the first two calls after a frequency change (a readback made after switching is not the check-in). It ends as soon as the new facility issues anything.
  - Engine notes are now shown on the Comms ATC card (D-021 promised this).
- **Not yet:** vectors (MVA importer), holding instructions, "cleared straight-in", procedure-turn rules, cancel-IFR handling at non-towered fields, circling.

### D-024 MVA import implementation — Accepted (2026-12-03)
Implements D-008's importer:
- **Parsing.** A minimal XML reader in `src/core/util/xml.ts`, with no new dependency. It refuses DTD and entity declarations, bounds nesting depth and file size, and matches elements by local name, ignoring namespace prefixes.
- **Strictness.** The AIXM parser accepts only what the FAA files contain: minimumLimit in FT, reference MSL, CRS84, one surface and patch per sector, closed rings. Anything else rejects that sector, and the importer refuses a file with any rejected sector. Values are never repaired.
- **Storage.** Each chart is stored as zod-validated JSON in `userData/mva/<sha256 prefix>.json`. Importing the same content twice is ignored. The source XML is read in place and never modified or copied. The navdata SQLite is a derived cache that is dropped on schema changes, so user imports are kept apart from it.
- **Lookup.** The value at a point is the maximum over every imported chart, per D-008 (FOMAH = 3000 with FUS3 and FUS5). There is no value outside all charts. Along a path, any uncovered sample makes the whole path unusable.
- **Age.** The panel warns when a chart was imported more than 365 days ago, a fixed value for now (D-008 asked for a user-set age).

### D-025 Vectors to final — Accepted (2026-12-03)
The engine gives radar vectors to the final approach course only with imported MVA charts (D-008, D-024). Without them it refuses, and the model says "unable vectors". Rules, from FAA JO 7110.65 4-8-1, 5-9-1 and 5-9-2:
- **Final course and gate.** The final course is the true bearing from the CIFP FAF to the next fix. The approach gate is 1 nm outside the FAF, or 5 nm from the threshold if that is farther.
- **Join point.** At least 2 nm outside the gate, with an intercept angle of 20°–30°. Headings are magnetic in 5° steps, using the variation the simulator reports; there are no headings without it.
- **Positioning leg.** When a direct intercept would join too close in, the aircraft first gets a heading to a turn point 5 nm before the join along a 30° intercept. Each tick the engine re-plans and issues "X miles from <FAF>, turn … heading …, maintain … until established on the final approach course, cleared … approach" as soon as a direct intercept works. If the aircraft moves more than 2 nm farther from the turn point than its closest, it gets a new heading.
- **Altitude.** The highest of the MVA (rounded up to 100 ft, over every imported chart) on the whole path from the aircraft to the FAF and the published FAF altitude. When the CIFP has a vertical path angle, the join point moves out until that altitude is at or below the path there (never intercept from above). Without a path angle the check is skipped and noted.
- **Established.** Within 0.5 nm of the final course and tracking within 30° of it, or in an approach phase of the filed approach. After that the assigned heading is released and altitude monitoring stops, as for an approach via a fix (D-023).
- **Triggers.** The pilot's request (`vectors_to_final`). A filed approach without a transition, within 25 nm of the destination, after radar check-in. `clear_approach` when no published start is on the route ahead. A clearance via a published fix is replaced when the pilot asks for vectors.
- **Descents.** Below the cleared altitude, altitudes are allowed down to the MVA along the next 3 minutes of flight (track, or the assigned heading).
- **Precision FAF altitudes (fix, KCLL ILS 35).** CIFP altitude codes G/H (FAF) and I/J (FACF) carry the "at" or "at or above" altitude in the first field and the glideslope altitude in the second (ARINC 424 5.29). They are now read as the fix's lower limit; before, an ILS FAF coded this way had no altitude, and vectors to it were refused.
- **Limits.** The final course is a straight line from the FAF to the next fix, so a final with curved (RF/arc) legs is not modeled correctly. Vectors stop at the edge of the imported charts. The engine does not know which facility's charts apply where charts overlap a center's airspace: it uses whatever was imported.

### D-026 Controller delivery, filler and silent readbacks — Accepted (2026-12-04)
From the first live flight with OpenAI. The controller sounded cheerful and padded transmissions with "thanks", "got it" and "readback correct".
- **Readbacks.** A correct readback gets no reply. The engine already says "readback correct" only for IFR clearances, and later holding instructions will be the other case. The record_pilot_readback result now carries `end_turn: true` when there is nothing to say, and the Realtime provider does not request a follow-up response. Before, the provider always asked the model to speak after a tool call, which forced it to fill the silence. Wrong or missing items still get the engine's correction only.
- **Delivery (prompt atc-v7).** Neutral, flat, brisk delivery. Conversational words are banned; "roger" is allowed only for a pilot report that needs no instruction. Engine text (`say`, controller tasks) is spoken word for word with nothing added.
- **Refusals (atc-v6).** The engine renders pilot-facing words when the pilot can fix the problem (no flight plan on file, VFR plan). Otherwise it is a plain "unable". "Stand by" is used only when ATC will speak again right away.
- **Push-to-talk.** X-Plane push-to-talk now keys the microphone in the window. A transmission with less than 100 ms of audio is never committed (the API rejects it); the pilot sees why instead.

### D-027 Runway names follow CIFP when X-Plane scenery lags a renumbering — Accepted (2026-12-04)
X-Plane's airport scenery (Global Airports apt.dat) can keep runway numbers that the AIRAC data has since changed. At KCLL the scenery still has 16/34 and 10/28. CIFP (AIRAC 2406), and so the in-sim GPS and current charts, has RW17/RW35 and RW11/RW29 at exactly the same thresholds. The pilot could not file runway 17.
- **Rule.** The repository names an apt.dat runway end with its CIFP designator when:
  - the CIFP threshold is within 0.1 nm;
  - the L/R/C suffix is the same;
  - the number differs by 1–2 (magnetic variation drift).
- **Consistency.**
  - Both ends must stay reciprocal. An end without its own CIFP record takes the reciprocal of the other.
  - A name that apt.dat already uses at that airport stays with its own runway.
  - An airport whose result would repeat a name keeps all its apt.dat names.
  - Formatting alone ("1" against "01") is not a rename.
- **Data.** The scenery name stays in `sceneryIdent`, and geometry always comes from apt.dat. Everything reads runways through the repository (flight plan, ATC phraseology, flight-state runway detection, map), so all of them use the current names.
- **Scale.** Over the installed AIRAC 2406 data, 536 of 12,673 airports with procedures are renamed this way. 568 airports have CIFP runways that match no scenery runway at all (a different layout, not a number): those are left unmatched and are not usable for procedures.

### D-028 Approach entry by chart name; radar frequencies known only from apt.dat — Accepted (2026-12-04)
- **Approach entry.** The flight plan accepts chart names ("RNAV 17", "ILS 35", "RNAV Z 14") as well as CIFP idents ("R17"). It reuses the approach matcher the engine uses for pilot speech, and the plan stores the CIFP ident. When several approaches match, the pilot is shown the list instead of the app picking one. When none match, the error lists the approaches published at the airport.
- **Radar frequencies.** Some approach frequencies exist only in an airport's apt.dat list, not in atc.dat; KCLL's "HOUSTON APP/DEP" 134.30 is one. Such a frequency is owned by `radar:<khz>`, which never equals an atc.dat facility id. The facility-boundary check therefore saw the pilot as outside the Houston TRACON and handed it to the TRACON, sometimes on the very frequency it was on. The engine then repeated "contact approach…" on every call.
  - **Membership.** A `radar:` owner now belongs to a facility when that facility publishes the frequency, or when its airspace contains the airport that publishes it.
  - **Same-frequency guard.** No handoff is ever issued to the pilot's current frequency or controller.

### D-029 Delivery-aware ATC tasks, vector start timing, session log — Accepted (2026-12-04)
From a live KDWH → FEPRA → KCLL flight, RNAV 17. Vectors began 25 nm south-east of the field with one 32 nm heading, and ATC was silent for 16 minutes. Then the model recited the departure clearance while the aircraft was airborne.
- **Auto vectors start late enough.** A filed approach without a transition starts vectors within 25 nm only when one of these holds: a turn joins the final directly; the positioning leg is at most 12 nm; the aircraft is within 12 nm of the field; or the filed route has stopped closing on the turn point. Until then the pilot flies the filed route.
- **Readback timer.** It starts when ATC audio stops playing, not when the engine creates the clearance.
- **Queued prompts.** A queued "how do you read?" is dropped when the pilot transmits.
- **Task delivery.**
  - Engine tasks carry `clearanceId`/`retryKey`.
  - On delivery, the clearance's timers restart.
  - A task that is never said (expired, disconnect) cancels its clearance and re-arms its trigger. Vectors re-plan on the next tick.
- **Session rotation.** Queued tasks carry over to the new session. Rotation happens after 50 min at a quiet moment, and by 57 min at the latest.
- **Vector updates after a readback.** Vectoring waits for the pilot's answer, not for a recorded readback, so a readback the model fails to record cannot stall it.
- **No airborne IFR re-read.** The engine refuses to re-issue the IFR clearance once airborne.
- **Session log.** `userData/logs/ai-YYYY-MM-DD.log` records tool calls, errors, final transcripts and the context given to the model on each turn (state tag, controller tasks). It is local only.
