# Streaming voice (Deepgram) — DIRECT mode (selected, default)

## Selected mode: browser ⇄ Deepgram directly (no gateway required)

The composer Mic runs **`deepgram-direct`**:

```
MediaRecorder (WebM/Opus, chunked) → POST /api/voice/token (short-lived token)
  → wss://api.deepgram.com/v1/listen?language=<sender DB language>&interim_results=true
  → POST/PATCH /api/messages/live/[sessionId] → streaming translation
  → liveTranslationDelta → the receiver's ONE evolving bubble
```

* The **permanent `DEEPGRAM_API_KEY` stays server-only**; the browser receives only the
  documented short-lived token (`/v1/auth/grant`, TTL 30 s default, used with `Bearer`).
* `VOICE_GATEWAY_URL` is **optional shared infrastructure** (for hosts that cannot expose
  the browser directly). It is **not required** and is empty by default.
* Progressive translation publication requires the direct path: when `TRANSLATION_QUEUE=1`
  the token route **rejects explicitly** (`queue_streaming_unsupported`). Queue flags are
  not changed by this feature.

## Environment variables (direct mode)

| Variable | Purpose |
| --- | --- |
| `DEEPGRAM_API_KEY` | **Required, server-only.** Needs at least **Member** permissions (`/v1/auth/grant`). |
| `DEEPGRAM_MODEL` | Streaming model. Default `nova-3` (nova-3's multilingual list includes Bengali). |
| `DEEPGRAM_LANGUAGE_MAP` | Optional JSON override, e.g. `{"bn":{"tag":"bn","model":"nova-3"}}`. |
| `DEEPGRAM_TOKEN_TTL_SECONDS` | Temporary-token TTL (documented default 30, max 3600). |
| `VOICE_GATEWAY_URL` | Optional. Leave empty for direct mode. |

## Start-up (local, direct mode)

```bash
npm install
npm run dev      # Next.js app: token route + app API + realtime (no gateway process needed)
npm run test:voice   # offline verification (no audio, no provider calls)
```

## Documented provider facts used here

* Temporary token: `POST /v1/auth/grant` with `Authorization: Token <API_KEY>` →
  `{ access_token, expires_in: 30 }`; `ttl_seconds` may be raised (max 3600); the websocket
  may outlive the token.
* Streaming: `wss://api.deepgram.com/v1/listen` + `interim_results=true`; `is_final` is the
  definitive transcript up to that point while interim guesses continue.
* Audio: containerized audio (WebM/Opus) must **omit** `encoding`/`sample_rate`; raw audio
  must send both.
* Control messages: `Finalize` (drain) then `CloseStream`.
* Languages: `language` is documented for **Streaming:Nova**; **nova-3's multilingual list
  includes Bengali**; tags are BCP-47 and a regional code with no model tag normalises to its
  base language (`en-GB` → `en`) → base code `bn` is used. `language=multi` is documented for
  streaming on nova-2/nova-3 (`endpointing=100` recommended) and nova-3 supports
  `language_hint`; an unsupported hint fails with HTTP 400 — which is why nothing is guessed.
* **Open blocker:** the verbatim Bengali row of the language table could not be read (the
  fetched documentation truncates that table). The app refuses unsupported languages rather
  than substituting, and the tag is overridable via `DEEPGRAM_LANGUAGE_MAP`.

## Stop semantics

`Stop` → `MediaRecorder.stop()` (its FINAL chunk is forwarded **before** finalization) →
`Finalize` → remaining results inside the bounded watchdog → `POST …/finalize` → the FINAL
translation reconciles the **SAME** bubble. Non-empty provisional speech is preserved as
`interim_only` (unconfirmed), and an empty finalize body can never erase accepted speech.

## Remaining real-environment checks (NOT performed here)

1. A live Deepgram connection with a real key (capture, latency, model behaviour).
2. Confirmation of the Bengali tag → `DEEPGRAM_LANGUAGE_MAP` override if required.
3. Whether the configured OpenRouter model returns an event-stream; otherwise the documented
   completed-response fallback applies (`translation.streamed: false`, never called streaming).
