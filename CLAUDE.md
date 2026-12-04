# CLAUDE.md

Guidance for Claude Code (and humans) working in this repository.

## What this is
Electron + Svelte 5 + TypeScript desktop app: X-Plane 12 telemetry → deterministic
flight and ATC engine → OpenAI Realtime voice controller. Read ARCHITECTURE.md
first, then the doc for the area you're touching.

## Non-negotiable rules
1. **Never fabricate aviation data.** No frequencies, fixes, courses, altitudes,
   runways or procedures from memory or as placeholders. Data comes from the
   navdata service with a source and cycle, or it is reported `unavailable`. Test
   fixtures may contain real values only when they were verified against installed data
   (cite the file).
2. **The AI never owns state.** Session state changes only through validated
   tools (`src/core/ai/tools`), which call the engine. Model output is untrusted.
3. **Simulator access is read-only.** Never add an outbound X-Plane message type
   outside the allowlist without an ADR in DECISIONS.md.
4. **Secrets stay in main.** No API keys in the renderer, IPC payloads, logs or the repo.
5. **`src/core` is pure TS**: no `electron`, no DOM, no direct network except through
   injected adapters. It must be unit-testable under Node.
6. **Validate every boundary with zod**: sim payloads, navdata rows, imported files,
   IPC, tool args.
7. **Units in names** (`altFt`, `gsKt`, `freqKhz`, `distNm`). Convert at the normalizer
   or the parser, never ad hoc.
8. **Cost discipline:** no new paid AI call path without going through `BudgetGuard`,
   and no per-tick AI usage. Proactive speech only through `ControllerTask` and the
   policy table (ATC_ENGINE §9).
9. **Stale telemetry stops position-dependent behavior.** Check `quality.stale`.
10. No placeholder implementations that look functional. Throw `NotImplementedError` or
    return `unavailable` and document it in ROADMAP.md.

## Conventions
- TypeScript `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
- Small modules. Named exports. No default exports in `core`.
- Tests next to the domain in `tests/unit/<module>`. Golden fixtures in `fixtures/`.
- Record significant choices in DECISIONS.md (D-###). Keep DATAREFS.md in sync with code.
- Phraseology changes need a unit test for the spoken form.

## Local environment facts (this dev machine)
- X-Plane 12.4.4 (Steam): `~/Library/Application Support/Steam/steamapps/common/X-Plane 12`
- Installed navdata: AIRAC 2406 (default data, no Custom Data)
- Test aircraft: `Aircraft/PiperWarrior/PiperWarrior.acf` (AeroSphere, ICAO PA28-161)

## Commands
```
npm run dev              # electron-vite dev (HMR)
npm run build            # production bundles in out/
npm test                 # vitest (no network, no sim)
XPLANE_ROOT="$HOME/Library/Application Support/Steam/steamapps/common/X-Plane 12" npm test   # + installed-data checks
MVA_DIR=~/Downloads/mva npm test   # + checks against the real FAA I90 MVA files
npm run typecheck        # tsc (node side) + svelte-check (renderer)
npm run probe:datarefs   # live sim DataRef probe → probe-report-*.json
npm run dist:mac         # unsigned local DMG (personal use, D-015)
```

## Layout notes
- `src/shared/ipc-contract.ts` is **zod-free and type-only imports**: the sandboxed preload
  can only `require('electron')`. Schemas live in `src/shared/ipc.ts`. A test enforces this.
- Settings: JSON in Electron `userData/settings.json`. Recordings: `userData/recordings/`.
- Mock scenarios: `fixtures/scenarios/*.json`, with a `_sources` map citing where any real value came from.
