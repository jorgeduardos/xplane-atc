# Decisions

ADR-lite log. Status: **Accepted** (proceeding), **Proposed** (default chosen,
awaiting owner confirmation), **Open** (needs owner input before the relevant phase).

---

### D-001 Stack: Electron + Svelte 5 + TypeScript strict + Tailwind + Vite (electron-vite) — Accepted
Kept as specified. `electron-vite` gives one Vite config for main, preload and
renderer with HMR. Alternative considered: Tauri (smaller binaries). Rejected
because the core needs Node (ws, SQLite, native PTT hook) and the team stack is TS.

### D-002 SQLite driver: `better-sqlite3` — Accepted (2026-12-02)
Synchronous, fast, mature. It needs `electron-rebuild` per Electron ABI and
platform (handled by electron-builder `install-app-deps`). Alternative:
`node:sqlite` (no native build). Revisit if Electron's bundled Node marks it
stable and it supports R-tree. Navdata import performance matters (apt.dat is large).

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

### D-008 Radar vectoring — Accepted (disabled by default)
No verified MVA data, so no vectoring for navigation. FAA MVA chart import is
a Phase 5+ task to scope later. Training scenarios may define explicit
sim-only vectoring areas.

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
