# X-Plane ATC (working title)

An AI voice air traffic controller for **X-Plane 12**, for home instrument
flight training. It watches your aircraft through X-Plane's local Web API,
follows your flight plan and clearances deterministically, and speaks as US
ATC through the OpenAI Realtime API, with push-to-talk on your headset.

> **Simulation only.** This is not operational ATC, not real-world navigation
> guidance, and not an approved flight training device. Navigation data comes
> from your simulator installation and may be out of date.

## Status

**Phase 1 (simulator connection) code complete.** Live dashboard from X-Plane, a mock simulator, or a recorded replay. No AI yet. See [ROADMAP.md](ROADMAP.md).

## Quick start

```
npm install
npm run dev        # opens the app; choose X-Plane, Mock or Replay on the right
npm test
```

With X-Plane running and a flight loaded: `npm run probe:datarefs`.

## Documents

| Doc | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | modules, interfaces, telemetry schema, state machine, events, risks |
| [ATC_ENGINE.md](ATC_ENGINE.md) | clearance lifecycle, validation, readbacks, compliance, facility routing, proactive policy |
| [OPENAI_INTEGRATION.md](OPENAI_INTEGRATION.md) | Realtime session design, tools, turn flows, cost model, budget guard |
| [DATAREFS.md](DATAREFS.md) | verified X-Plane DataRefs and units |
| [TESTING.md](TESTING.md) | test strategy, mocks, recorded sessions, reference scenario |
| [DECISIONS.md](DECISIONS.md) | architecture decisions, including open ones |
| [ROADMAP.md](ROADMAP.md) | phased plan |
| [CLAUDE.md](CLAUDE.md) | rules for AI-assisted development in this repo |

## Requirements (planned)

- X-Plane 12.1.4+ (12.4+ recommended) with the Web API enabled (default, port 8086). Network setting must not be "Disable incoming traffic".
- macOS 13+ or Windows 10/11.
- Your own OpenAI API key. Stored in the OS keychain. Cost limits are configurable.
- A headset and a push-to-talk button (keyboard, or a yoke button bound in X-Plane).
