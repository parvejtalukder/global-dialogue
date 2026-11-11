# Voice streaming (speech → text → live translation)

How a spoken message travels: **browser recognition → server translation →
live translation deltas → receiver bubble**. This document is the verification
report for Part 4 (client push / server broadcast / receiver render) of the voice
pipeline, and records exactly what was verified, what was fixed, and what remains
open.

Recognition uses the **browser `SpeechRecognition` API** (no external STT
provider; the earlier Deepgram path was removed).

## 1. Client: what is pushed while the user is talking

| Endpoint | When it is called | Payload |
| --- | --- | --- |
| `POST /api/messages/live` | once, when recording starts | `receiverId`, `sessionId`, languages |
| `PATCH /api/messages/live/[sessionId]` | **every changed recognition result** — interim *and* final | `revision`, `originalText` (confirmed words only), `provisionalText` (current hypothesis) |
| `POST /api/messages/live/[sessionId]/segment` | **only** on size-triggered rollover (`planRollover`, 3000 chars) | closed text prefix |
| `POST /api/messages/live/[sessionId]/finalize` | Send is pressed | — |
| `POST /api/messages/live/[sessionId]/interrupt` | user cancels | reason |
| `PATCH …/retry`, `PATCH …/correct`, `GET …/live/[sessionId]` | recovery / reads | — |

- Submission is **event-driven**: no interval, no debounce, no sentence gate. The
  first hypothesis is pushed immediately and every change after it, so the server
  always has the newest hypothesis in flight.
- **Stop is Send.** `MessageInput` routes the Send button to `voice.send()`,
  which drains the pending patch (`beginDrain()`) and then locks the session
  (`lock()`) before finalizing — idempotent, so a second press is a no-op.
- Confirmed text and the unstable hypothesis are always kept in separate fields.
  A hypothesis is **never** promoted to `originalText` by the client.
- `POST /api/messages/live/[sessionId]/preview` exists server-side and is covered
  by `audit/voice/live.preview.test.mjs`, but **the browser client never calls
  it** (no `apiFetch` caller). The same provisional-translation capability is
  delivered by the `PATCH` snapshot's `provisionalText`. Either wire it up or
  remove it; nothing depends on it today.

## 2. Server: translation and the delta broadcast

`src/lib/server/live.js` (`applySnapshot`) resolves the target language from the
recipient's **current** DB language at request time and persists it in the atomic
transition (`translation.targetLanguage` / `sourceLanguage` / `targetResolvedFrom`),
then schedules translation **immediately** — one code path per revision, no timer.

For the newest revision it prefers the streaming path (`translateTextStream`) and
broadcasts over `liveTranslationDelta` to **both** participants' rooms
(`user:<receiver>`, `user:<sender>`):

```
{ messageId, sessionId, revision, attemptId, seq: 1..n, text, done: false }   // growing, cumulative
{ messageId, sessionId, revision, attemptId: null, seq: 0,  text, done: true } // stream complete
```

Then the **durable** commit is emitted as `liveMessage` with
`translation.status = "done"`, `streamed = true` and `provisional` reflecting the
source (`true` when the input was still an unstable hypothesis, `false` for
confirmed text). Deltas are ephemeral — they are never written to MongoDB — and
no audio is persisted or broadcast anywhere: only transcript + translation.

Fallbacks and recovery:

- A provider without SSE raises `provider_stream_unsupported`; the pipeline falls
  back to a single completed response, committed with `streamed: false`.
- On rollover, each closed prefix is translated on its own and committed to
  `segments[]` idempotently, in order; later sentences are not clobbered.
- `retryTranslation` / `correctTranscript` use `awaitFinal` durability
  (`maxDuration = 60`); `recoverStale` settles abandoned `finalizing` documents as
  `failed` (`finalize_abandoned`), and the queue worker re-reads the **persisted**
  target language.

## 3. Receiver: rendering the streamed translation

`useChat` subscribes to both channels (`liveMessage` and `liveTranslationDelta`);
`applyLiveDelta` merges a delta into the **existing** bubble keyed by `messageId`
(never a new message), ordered by `(revision, attemptId, seq)` so obsolete output
can never overwrite newer output.

`MessageBubble` renders, for a voice message:

- **receiver** → `readableLiveText(message)` with the "Live — may change" note
  while `liveDeltaIsNewest(message)`; a **provisional** badge when
  `translation.provisional` is set;
- **sender** → the original transcript (`transcript.originalText`, with the live
  hypothesis while speaking) plus the mic indicator;
- a failed bubble, and a mic glyph in the sidebar conversation preview
  (`ConversationItem`), driven by `lastMessageIsVoice` from
  `GET /api/messages/conversations`.

### Defect fixed in this pass — the bubble froze after the first commit

`MessageBubble` selected text with `readableTranslation()`, which returns **any**
durable `translatedText` before it even looks at `liveDelta`. Because the first
live translation commits within milliseconds of the first snapshot, the streamed
text stopped being displayed after that point: the bubble only advanced on each
new commit, i.e. *not* sentence-by-sentence.

- `src/lib/client/liveReducer.js` — new `liveDeltaIsNewest()` and corrected
  `readableLiveText()`: an authoritative **FINAL** always beats a late partial;
  otherwise the **newer revision** wins; a tie keeps the committed text, so a
  delta at the committed revision can never make the text regress.
- `src/components/chat/MessageBubble.jsx` — uses `readableLiveText(message)` for
  the receiver and drives the live note from `liveDeltaIsNewest(message)`.

### Defect fixed in this pass — delta listener was never unsubscribed

`useChat.js` registered `socket.on("liveTranslationDelta", handleLiveDelta)` but
the cleanup block was missing the matching `off`, so the subscription/cleanup pair
was asymmetric. Fixed with `socket.off("liveTranslationDelta", handleLiveDelta)`.

## 4. Verification

Everything below was executed against the real modules with a mocked database, an
injected streaming provider and a fake Socket.IO server. New suite:
`audit/voice/streaming.pipeline.test.mjs` (E1–E7) — **47 assertions, 0 failures**.

| Check | Command | Result |
| --- | --- | --- |
| streaming pipeline (new) | `node audit/voice/streaming.pipeline.test.mjs` | 47/47 pass |
| voice suite (includes the new one) | `npm run test:voice` | exit 0 — service 22, hardening 20, regression 12, target-language 28, state-machine 48, persistence.delivery 63, preview 49, segments 35, finalize 10, reducer/segments/pipeline/receiver/mount/progressive/send + contract suites |
| groups / realtime / firebase / images / queue / queue:hardening | `npm run test:groups`, `test:realtime`, `test:firebase`, `test:images`, `test:queue`, `test:queue:hardening` | all exit 0 |
| lint / build / identifiers | `npm run lint`, `npm run build`, `npm run audit:identifiers` | 0 errors (5 pre-existing warnings), compiled successfully, no unresolved identifiers |

## 5. Honest limitations

- Verified with a **mocked** DB, a fake streaming provider and a fake Socket.IO
  server — no real browser microphone, no real WebSocket connection, no live
  Azure Translator call, no real MongoDB.
- "Sentence by sentence" has two mechanisms: the **fragment stream**
  (`liveTranslationDelta`, cumulative text + completion marker) for the newest
  revision, and **per-sentence `segments[]`**, which the browser only reaches via
  the >3000-char rollover. Short utterances stream; they do not produce segments.
- Whether the provider emits token-level SSE is provider-dependent; on a
  non-streaming provider the experience degrades to per-commit updates
  (`streamed: false`) — by design, and not exercised against the real provider.
- `POST …/preview` remains an unreferenced endpoint on the browser path.
