# OpenAI Integration

Source: OpenAI developer docs (Realtime guides, VAD, conversations, latency and
cost, pricing), read 2026-12-02. The former **VERIFY** items were checked on 2026-12-03
against the API reference (developers.openai.com/api/reference/resources/realtime),
the conversations and WebSocket guides, the model pages and the pricing page. See §13.

## 1. API choice

**OpenAI Realtime API (GA) over WebSocket from the Electron main process.**

- Speech-to-speech with function calling in one session. This gives the lowest latency and natural prosody.
- WebSocket (not WebRTC) because the client is server-side Node: the API key stays in main, and main already owns the event loop and the tools. WebRTC is recommended for browsers, which would need ephemeral keys and would put tool routing in the renderer.
- GPT-Live (`/v1/live/sessions`, billed per second) was considered and not chosen. Per-second billing is worse for push-to-talk usage with long silences, and its tool model was not evaluated (**VERIFY** if revisited).

Connection: `wss://api.openai.com/v1/realtime?model=<model>`, header
`Authorization: Bearer <key>`. No `OpenAI-Beta` header (GA). First server event:
`session.created`. Then send `session.update`. Hard session cap: **60 min**.

## 2. Models and operating modes

Model and voice are user-configurable. Defaults (to be confirmed by benchmark, ROADMAP Phase 3):

| Mode | Realtime model | Notes |
|---|---|---|
| Economy (default) | `gpt-realtime-2.1-mini` | target < $0.50 per flight hour |
| Balanced | `gpt-realtime-2.1-mini` + escalation | escalates single complex turns (see §8) |
| Premium | `gpt-realtime-2.1` | ~3× audio cost |

Voices in docs: alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin,
cedar. **The voice cannot change after a session has produced audio**, so
per-facility voices need one Realtime session per voice (see §7).

## 3. Session configuration

```jsonc
{
  "type": "session.update",
  "session": {
    "type": "realtime",
    "model": "gpt-realtime-2.1-mini",
    "output_modalities": ["audio"],
    "instructions": "<static ATC system prompt — stable for caching>",
    "tools": [ /* static tool list — stable for caching */ ],
    "tool_choice": "auto",
    "audio": {
      "input":  { "format": { "type": "audio/pcm", "rate": 24000 }, "turn_detection": null,
                  "transcription": { "model": "gpt-4o-mini-transcribe" } },
      "output": { "format": { "type": "audio/pcm", "rate": 24000 }, "voice": "cedar" }
    },
    "truncation": { "type": "retention_ratio", "retention_ratio": 0.8 }
  }
}
```

`turn_detection: null` gives true push-to-talk: the server never decides
turns on its own.

## 4. Turn flows

**Pilot transmission (PTT):**

1. PTT down: if ATC audio is playing, stop playback, send `response.cancel` (if a response is in progress), and send `conversation.item.truncate {item_id, content_index: 0, audio_end_ms: <ms actually played>}`. Send `input_audio_buffer.clear`.
2. While held: `input_audio_buffer.append {audio: base64 PCM16 24 kHz mono}` every ~40 ms. **Nothing is sent outside PTT.**
3. PTT up: if held < 250 ms, discard (`input_audio_buffer.clear`). Otherwise send `conversation.item.create` with a tiny **context item** (`[RADAR] …` compact snapshot, ≤ 120 tokens, only fields that changed since the last one), then `input_audio_buffer.commit`, then `response.create`.
   - The context item is placed *before* the audio so that the history stays append-only (cache friendly).
   - It also carries the **frequency context**: `[FREQ 134.450 → Houston Approach (KIAH_TRACON)]`. The model answers as that facility only.
4. If the pilot's tx frequency maps to **no facility**, skip `response.create` (silence), and keep the item as a note.

**Proactive transmission (ControllerTask):**

1. Scheduler confirms the channel is clear (ATC_ENGINE §6).
2. `conversation.item.create` with `role: "user"`, with `role: "system"` (verified: allowed in conversation items, `input_text` only) and text `[CONTROLLER TASK] facility=…; reason=…; say: "<rendered phraseology>"; expect_readback=true`.
3. `response.create` with `response.instructions` restating "speak exactly the provided transmission; do not add instructions".
4. `response.output_audio.delta` → playback. `response.output_audio_transcript.done` → audit (ATC_ENGINE §6).

**Function calls:** on `response.function_call_arguments.done` (or the
function_call item in `response.done`), the ToolRouter validates and executes,
then sends `conversation.item.create {type: "function_call_output", call_id,
output: JSON}` and `response.create`. Verified: the new `response.create` is required.

## 5. Tools

All tools return the `ToolResult` envelope (ARCHITECTURE §8) with timestamps,
sources, nav cycle, units and `unavailable[]`. Argument schemas are zod and
exported to JSON Schema (`zod-to-json-schema`) so that one source of truth
drives both validation and the tool definitions.

| Tool | Class | Notes |
|---|---|---|
| get_aircraft_state | read | compact: pos, alt (ind/pressure), hdg, trk, gs, vs, squawk/mode, COM tx freq, phase, staleness |
| get_flight_plan / get_cleared_route | read | |
| get_active_clearances | read | includes readback status |
| get_airport_information / get_runway_information / get_available_runways | read | navdata, plus wind components per runway |
| get_airport_frequencies / get_controlling_facility | read | facility-aware (atc.dat) |
| get_weather_information | read | sim weather at the aircraft or airport, labeled "simulator weather" |
| get_waypoint_information / get_distance_to_waypoint / get_bearing_to_waypoint | read | |
| get_available_approaches / get_approach_procedure / get_approach_transition | read | CIFP-derived legs and restrictions |
| get_airspace_information | read | |
| calculate_descent_profile / calculate_intercept_heading | read | engine math |
| validate_proposed_clearance | read | dry run of ATC_ENGINE §3 |
| issue_clearance | **mutation** | must pass validation. Returns the rendered phraseology the model must speak |
| assign_squawk_code | mutation | engine picks a code from a sim-local pool |
| transfer_controller | mutation | records the handoff. Returns the facility name and frequency to speak |
| record_pilot_readback | mutation | structured slots plus transcript |
| request_radio_transmission | mutation | lets the model ask the scheduler for a follow-up (e.g. "stand by" then answer) |

Tools that would fly or configure the aircraft are not exposed and do not exist.

To reduce cost, most turns need **no tool call** because the context item
already carries the radar picture. Tools are for lookups (procedures,
frequencies) and mutations.

## 6. Prompting

- **Static system prompt** (cached): role, US FAA phraseology rules, brevity, in-character, never invent data (use tools or say "unable" / "stand by"), never coach in normal mode, how to read `[RADAR]`, `[FREQ]` and `[CONTROLLER TASK]` tags, and a readback-check procedure (call `record_pilot_readback` after any readback).
- Per-facility differences go in the context tag, not in `instructions`, because changing instructions busts the cache.
- Few-shot exchanges (ground, tower, departure, approach) in the static prompt.

## 7. Session management

- **One session per voice/facility group** is optional (premium realism). The default is a single session with one voice. Multi-voice mode keeps 2–3 sessions (e.g. tower/ground and radar facilities) but opens them lazily and closes idle ones after 5 min, which costs nothing while idle (billing is per response).
- **Rotation**: at 50 min, or on a reconnect after a network drop, open a new session and seed it with a compact text summary: callsign, plan, cleared route, active assignments, current facility, and the last 4 transmissions as text. The old session closes after the new one is ready.
- **Retries**: on WebSocket close, exponential backoff and seed. A pilot transmission captured during an outage is kept and replayed as audio if < 15 s old, otherwise dropped with a "say again" from ATC.
- **Compaction**: at controller handoffs (natural boundaries), if conversation audio exceeds a threshold, rotate the session with a summary instead of deleting items. Deleting items invalidates the cache from that point.

## 8. Escalation (balanced mode, evaluated in Phase 6)

Complex, low-frequency decisions (reroute around weather, an emergency, an
ambiguous multi-part request) can be sent to a text reasoning model
out-of-band. The engine produces a proposal, then validation, then the
Realtime model voices it. Decide after benchmark data exists.

## 9. Cost model

Pricing (per 1M tokens, docs 2026-12-02; stored in `pricing.json`, editable, never hardcoded):

| Model | Audio in / out / cached | Text in / out / cached |
|---|---|---|
| gpt-realtime-2.1-mini | $10 / $20 / $0.30 | $0.60 / $2.40 / $0.06 |
| gpt-realtime-2.1 | $32 / $64 / $0.40 | $4.00 / $24.00 / $0.40 |

Audio rates: user audio ≈ 1 token / 100 ms, assistant audio ≈ 1 token / 50 ms.
Billing is per response, and the full history is re-billed each turn
(cached portion at the cached rate).

**Estimate, 1 h IFR training flight, economy:** 25 pilot transmissions (avg 4 s),
35 ATC transmissions (avg 6 s), about 50 responses including tool turns,
average context of about 3.5k text (prompt + tools + tags) and about 2.6k audio
tokens, about 85% cache hit.

| Component | Tokens | Cost |
|---|---|---|
| ATC audio out | 35 × 6 s × 20/s ≈ 4,200 | $0.084 |
| Uncached input per response (new audio ~300, text ~300) × 50 | 15k audio, 15k text | $0.150 + $0.009 |
| Cached input × 50 (≈2.3k audio + 3.2k text) | 115k audio, 160k text | $0.035 + $0.010 |
| Text out (tool args, etc.) | ~3k | $0.007 |
| Pilot transcription (gpt-4o-mini-transcribe, $0.003/min) | ~2 min | ~$0.006 |
| **Total** | | **≈ $0.30 / h** |

Premium mode under the same assumptions comes to about $0.95/h. The estimate
is most sensitive to uncached audio input, which is why the history stays
append-only, tags are compact, and proactive calls are limited to the policy
table. **This is an estimate, not a measurement.** The Phase 3 benchmark on
recorded sessions replaces it.

## 10. Usage metering and budget guard

- Source of truth: `response.done.response.usage` (`input_token_details.{text,audio,cached}_tokens`, `cached_tokens_details`, `output_token_details`). Computed per response and stored in SQLite (`usage_events`), with session, model and pricing version.
- Transcription usage from `conversation.item.input_audio_transcription.completed` usage.
- Dashboard: session cost, cost per flight hour (sim-unpaused time), token breakdown, request and tool-call counts, month to date, projected month.
- **BudgetGuard** sits in front of every billable send (`response.create`, `input_audio_buffer.append`). Limits: per session, per day, per month. At warning level it shows a UI banner. At the limit it blocks paid requests, shows an ATC-silent banner, and the app keeps tracking telemetry. The guard is enforced in main and cannot be bypassed from the renderer.
- Pre-flight estimate is shown from the cost model with the selected mode.

## 11. Offline and mock testing

`MockAiProvider` implements `AiProvider` with no network calls:

- Pilot audio is replaced by text input (dev panel) or by fixture transcripts.
- Responses are driven by a rule table or scripted conversation fixtures that exercise the ToolRouter for real (tools are validated and executed against real core services).
- Output is spoken by OS TTS (`speechSynthesis` in the renderer) or shown as text.
- A recorded-session runner replays telemetry and scripted pilot lines through the whole engine. CI uses it.

## 12. Security

- The API key is stored with Electron `safeStorage` (Keychain on macOS, DPAPI on Windows), as an encrypted blob in `userData`. It is decrypted in main only when connecting.
- The key never crosses IPC. The renderer can only call `secrets.set(key)` (write-only) and `secrets.status()` (configured yes/no, last 4 characters).
- The key is redacted from logs (logger serializer).

## 13. Verified API facts (2026-12-03)

- Connect: `wss://api.openai.com/v1/realtime?model=…`, `Authorization: Bearer`. No `OpenAI-Beta` header appears in any GA example. First event `session.created`, then `conversation.created`. Session cap 60 min.
- `session.update` needs `session.type: "realtime"`. The model is set by the URL, not the update. Voice can't change once audio was produced.
- Paths: `output_modalities`, `instructions`, `tools[] {type:"function", name, description, parameters}`, `tool_choice`, `audio.input.{format, transcription.model, turn_detection:null}`, `audio.output.{format, voice, speed}`, `truncation` ("auto" | "disabled" | `{type:"retention_ratio", retention_ratio}`).
- Item roles in `conversation.item.create`: user, assistant, **system** (`input_text` only). The `developer` role exists only in `response.create.input`.
- Function calls: `response.function_call_arguments.done {call_id, name, arguments, item_id}`, and also as `function_call` items in `response.done.response.output[]`. Reply with `function_call_output {call_id, output}`, then `response.create`.
- Audio out: `response.output_audio.delta` (base64) and `.done`. Transcript: `response.output_audio_transcript.delta/.done {transcript}`.
- Input transcription: `conversation.item.input_audio_transcription.completed {item_id, transcript, usage}`. Usage is `{type:"tokens", input_tokens, output_tokens}` or `{type:"duration", seconds}`.
- Usage: `response.done.response.usage {input_tokens, output_tokens, input_token_details {text_tokens, audio_tokens, image_tokens, cached_tokens, cached_tokens_details {text_tokens, audio_tokens, image_tokens}}, output_token_details {text_tokens, audio_tokens}}`.
- `input_audio_buffer.commit` creates the user item but **no response**. `response.create` supports `instructions`, `conversation: "none"` (out of band), `metadata`, `input`, `tools`, `max_output_tokens`.
- Error: `{type:"error", error {type, code, message, param, event_id}}`.
- Transcription prices: gpt-4o-mini-transcribe $0.003/min, gpt-4o-transcribe $0.006/min.
