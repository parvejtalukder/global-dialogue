# Shared Translation Queue (Redis + BullMQ)

Adds a durable, multi-process translation pipeline that is **shared** by ordinary
text messages and live voice sessions, while preserving their different
semantics. **Default OFF**: with `TRANSLATION_QUEUE=0` the app keeps its current
in-process behavior exactly.

## Architecture

```
request ──▶ Mongo (authoritative message + durable INTENT)   [never calls provider]
                          │
        dispatcher ───────┘  (idempotent enqueue, jobId = intentId)
                          ▼
                   Redis / BullMQ  ──▶  worker(s) ──▶ translateText()
                          │                              │
                          ▼                              ▼
              Redis emitter (Socket.IO)        Mongo guarded update
                          │                              │
                          └────────▶ user:<id> rooms ◀───┘  + DB reconnect recovery
```

Key modules (`src/lib/queue/`):
- `config.js` – env-driven configuration (no secrets logged).
- `intents.js` – durable outbox in `translation_intents`: revision-aware
  coalescing, deterministic job IDs, per-kind priority, FIFO `pendingBatch`.
- `executor.js` – app boundary: queue ON ⇒ persist intent (+ close the message
  marker); queue OFF ⇒ caller's `direct` path (unchanged behavior). **No silent
  fallback to direct provider calls when the queue is enabled.**

## Free fallback provider (background jobs included)

`translateText` (`src/lib/server/translate.js`) wraps the Azure Translator call with a
**key-less fallback** (`@vitalets/google-translate-api`, `src/lib/server/freeTranslate.js`).
Every background path that already calls `translateText` inherits it unchanged:
`worker-core.js:117` (direct messages) and `worker-core.js:206` (group turns), plus the
app routes (`/api/translate/get`, `/api/messages/send/[id]`, live session routes).

- It triggers on a missing key, HTTP/transport errors, rate limits, timeouts, malformed
  responses, and rejected/empty/truncated output.
- If the fallback also fails, the ORIGINAL error is rethrown, so `provider_rate_limit`
  pause-recording (`worker.js:72`), queue retries and per-language failure handling are
  untouched.
- ONE boundary is deliberate: when the shared provider gate pauses Azure or the local
  provider slot is exhausted, `worker.js` throws a DEFERRAL before `translateText` runs, so
  no free call is made — the job is simply retried. Disable the fallback entirely with
  `TRANSLATE_FREE_FALLBACK=0` (`audit/voice/free.fallback.test.mjs` covers the contract).
- `reconcile.js` – closes the message-save → intent-create gap by scanning the
  message-embedded `translationQueue` marker.
- `worker-core.js` – pure per-intent logic (idempotent, DI, deferral-aware).
- `dispatcher-core.js` – pure dispatch pass: FIFO + bounded fairness + priority +
  queue-aware reconciliation of stuck intents.
- `leases.js` – queue-GLOBAL concurrency semaphore + per-session execution leases
  (owner tokens, renewal, CAS release, monotonic fence).
- `ratelimit.js` – **shared** provider limiter + extend-only Retry-After pause.
- `redis.js` / `queues.js` / `worker.js` / `dispatcher.js` – real wiring.
- `emitter.js` – Socket.IO Redis emitter (worker → rooms).

## Job types & semantics

| Kind | One job per | Coalescing | Terminal guard |
|------|-------------|------------|----------------|
| `TEXT` | message/version | never (distinct texts all run) | guarded on `textMessage.translationStatus === "pending"` |
| `VOICE_LIVE` | session | supersedes only STRICTLY OLDER live work; skipped if a newer live or a covering final exists; a live intent older than `transcriptRevision` is a no-op | guarded on `liveState === "live"` + `translation.revision < revision` |
| `VOICE_FINAL` | session | supersedes live work at revision ≤ final (final is authoritative) | guarded on `liveState === "finalizing"` + matching `claim` |
| `RETRY` | message/version | n/a (explicit, bounded) | claim / attempt ownership |

- Conversation display ordering is preserved because messages are **persisted
  first** and the client orders by stored data, not translation completion.
- Job IDs are deterministic (`tr-<intentId>`) — **no secrets, no transcript text**.
- Transcript revision and translation revision stay **separate**.
- On failure the **latest readable translation is preserved** (guarded update).

## Durability of live vs final (explicit)

- **Live snapshots are BEST-EFFORT.** A snapshot is coalesced, may be superseded,
  and is NOT given an atomic recovery marker; a snapshot lost to a crash, staleness,
  or coalescing is simply not translated. This is by design — the next snapshot or
  the finalization covers the text.
- **Finalization (finalize / retry / correct) is DURABLE.** The retry state
  transition and its `translationQueue` recovery marker are written in ONE atomic
  MongoDB update (no gap); finalize/correct write the marker atomically with the
  terminal transition. Any that is not turned into a durable intent is recovered
  by reconciliation, and its revision is resolved from the message's authoritative
  `transcriptRevision`.

## Reliable persistence → queue handoff (outbox)

1. The message carries a `translationQueue` marker written **atomically** with
   the message insert (text) or the guarded terminal transition (voice finalize/
   correct/retry). The separate durable intent is then created in the normal path.
2. If the process crashes between the two writes, `reconcile.js` scans messages
   whose marker is still `pending` (past `QUEUE_RECONCILE_GRACE_MS`) and creates
   the durable intent **idempotently** (upsert by `dedupeKey`), then flips the
   marker to `queued`. The save→intent gap is therefore closed.
3. The dispatcher picks **pending** intents (oldest first), enqueues, and marks
   progress **only after** `queue.add()` succeeds. A failed enqueue leaves the
   intent `pending` for the next pass — a Mongo success is never lost.
4. `reconcileDispatched()` inspects the ACTUAL BullMQ job for any intent still
   `dispatched` past `QUEUE_DISPATCH_STALL_MS`: job missing/pruned ⇒ re-pend; job
   `completed` ⇒ mark intent `done`; job `failed` ⇒ mark intent `failed`. An
   intent is therefore never left permanently `dispatched`.
5. A same-ID enqueue where the job already exists returns that job; the
   dispatcher inspects its state and settles the intent `done`/`failed` instead of
   blindly re-marking it `dispatched`.
6. BullMQ stalled-job handling + Mongo revision/claim guards cover crashes
   mid-job.

## Provider load control

- **Queue-GLOBAL concurrency** (`QUEUE_GLOBAL_CONCURRENCY`) via a Redis semaphore
  (`leases.js`) across ALL workers — BullMQ's own `concurrency` is per worker, so
  `QUEUE_CONCURRENCY` is only a local cap and the semaphore is the real ceiling.
- **Shared, cross-worker** request-rate limiter (`ratelimit.js`) via Redis —
  separate workers/queues cannot independently exceed the shared quota.
  `QUEUE_RATE_MAX` / `QUEUE_RATE_DURATION_MS`, `QUEUE_MAX_ATTEMPTS` (bounded).
- **Per-session execution lease**: at most ONE translation per session across all
  workers (owner token + renewal + CAS release + monotonic fence).
- **Local deferrals** (our own limiter, a busy session lease, a full global slot)
  do NOT consume a provider retry attempt and never settle the message: they are
  raised as `RateLimitError`, so BullMQ re-defers instead of failing.
- Transient provider errors (`provider_rate_limit`, `provider_timeout`,
  `provider_http` 5xx) are retried; invalid ones (`provider_truncated`,
  `provider_empty`, `provider_malformed`) fail fast.
- Provider `Retry-After` is honored (pauses **all** workers) and is **extend-only**
  — a shorter concurrent pause can never shrink a longer one.
- **Execution-time fairness** (`scheduler.js` + `leases.js`): finalization gets
  BullMQ priority 1 (vs live 5, text 10) and dispatches are weighted round-robin,
  BUT the real guarantee is (a) **aging** — a waiting job's precedence rises one
  step per `QUEUE_AGING_STEP_MS`, so long-waiting text outranks fresh work (a
  bounded-wait guarantee), and (b) **class-reserved slots** — at least
  `QUEUE_RESERVED_FOR_TEXT` of `QUEUE_GLOBAL_CONCURRENCY` worker slots are always
  available to non-high work. The per-pass high-priority cap is only a secondary
  bound.
- **Result fencing is atomic with the commit.** A worker sets
  `translation.executionOwner` before translating; the result
  `findOneAndUpdate` includes that owner in its filter, so a superseded worker's
  write fails AT COMMIT — not merely checked before a later write.
- Current models/providers are unchanged.

## Multiple application processes

- Coordination is **shared** (Mongo + Redis), not process-local.
- Set `SOCKET_REDIS=1` (with `REDIS_URL`) to enable the Socket.IO Redis adapter
  so worker emits reach sockets on any instance.
- **Sticky sessions are required** if HTTP polling stays enabled with more than
  one instance.
- Redis Pub/Sub is **not** durable delivery; DB-backed reconnect recovery remains
  the fallback.

## Operational controls

- Server-enforced limits: `MAX_MESSAGE_LENGTH`, `MAX_ACTIVE_SESSIONS`,
  `MAX_SESSION_MS`, `REQUEST_MAX_PER_WINDOW` / `REQUEST_WINDOW_MS`, and the
  existing `MAX_TRANSLATION_ATTEMPTS`.
- Graceful shutdown: worker drains then closes (`SIGINT`/`SIGTERM`).
- Metrics are privacy-safe: queue age/depth, active jobs, provider latency/errors,
  retries, safe correlation IDs. **No** message content, audio, tokens,
  credentials, or raw provider responses are logged.
- Retention: `QUEUE_RETENTION_COMPLETED` / `QUEUE_RETENTION_FAILED` bound BullMQ
  job history. Terminal intents are marked `done`/`failed`; a TTL index on
  `translation_intents.createdAt` may prune them ONLY once no unresolved work
  remains (never drop the collection while any intent is `pending`/`dispatched`).

## Required packages & services (NOT installed by this change)

Services: a Redis server (for BullMQ + optional Socket.IO adapter/emitter).

Packages (state these before installing; follow the environment's permission
rules — they were **not** installed in this change):

```bash
npm install bullmq ioredis redis @socket.io/redis-adapter @socket.io/redis-emitter
```

Until these are installed, keep `TRANSLATION_QUEUE=0` so nothing imports them.
`redis.js`, `queues.js`, `worker.js`, `emitter.js`, and `server.mjs` use **lazy**
`import()` — the app starts fine without the packages while the queue is OFF.

## Configuration

**Merge** the queue block into your EXISTING `.env` — never overwrite it with
`.env.example` (that would drop real credentials). The block is appended at the
end of the repo `.env` with `TRANSLATION_QUEUE=0`. Minimum to enable:

```
TRANSLATION_QUEUE=1
REDIS_URL=redis://localhost:6379
QUEUE_GLOBAL_CONCURRENCY=4      # shared ceiling across all workers
SOCKET_REDIS=1                  # only for multiple app instances
```

## Exact commands

```bash
# App (must use server.mjs so Socket.IO shares the HTTP server)
npm run dev            # dev
npm run start          # prod

# Dispatcher (one is enough; several are safe — dispatch is idempotent)
npm run dispatcher     # = node --env-file=.env scripts/dispatcher.mjs

# Worker — start with ONE, then add a deliberate, BOUNDED number.
# Worker count is NOT unlimited: every provider call is capped by the shared
# QUEUE_GLOBAL_CONCURRENCY semaphore and QUEUE_RATE_MAX across all workers.
npm run worker         # = node --env-file=.env scripts/worker.mjs

# Drain / maintenance (rollback safety; see the Rollback section)
npm run drain -- status   # markers / intents / queue jobs
npm run drain -- on       # stop admitting NEW work (existing work drains)
npm run drain -- wait     # block until settled
npm run drain -- off
```

> A bare `npx next dev` will NOT serve Socket.IO — always use `server.mjs`.

## Tests

Mocked / offline (no Redis, no Mongo, no provider). These prove LOGIC/CONTRACTS;
they do NOT prove distributed guarantees.

```bash
npm run test:queue              # audit/queue/queue.test.mjs            (22)
npm run test:queue:hardening    # audit/queue/queue.hardening.test.mjs (42)
node audit/voice/live.service.test.mjs   # + other audit/voice/*.test.mjs
```

Covers: two distinct texts both translated; duplicate jobs don't duplicate; latest
voice wins without unbounded backlog; final supersedes live (and is not superseded
by an older live); text not starved (per-pass fairness cap); Mongo-success +
enqueue-failure recovery; stuck intents reconciled (missing/completed/failed);
older live cannot supersede newer; local deferrals don't settle or burn retries;
global concurrency + session lease limits; extend-only pause; unauthorized access
rejected.

### BLOCKED: real Redis + MongoDB integration suite

`audit/queue/integration/redis-mongo.integration.mjs` spawns multiple real worker
PROCESSES (`child-worker.mjs`) and exercises, against real Redis + MongoDB with a
fake provider: cross-process work distribution and the shared concurrency
ceiling; duplicate delivery; enqueue failure against a dead Redis; session-lease
expiry; extend-only pause; and crash recovery (a worker killed mid-job whose work
is re-delivered and completed). It is **BLOCKED** until infrastructure exists and
prints BLOCKED otherwise:

```bash
QUEUE_INTEGRATION=1 REDIS_URL=redis://localhost:6379 \
MONGODB_URI=mongodb://localhost:27017 QUEUE_TEST_DB=gd_queue_it \
node audit/queue/integration/redis-mongo.integration.mjs
```

It writes ONLY to an isolated test DB/keyspace and uses a fake provider. It has
NOT been run here; **a BLOCKED suite is not a passed integration test**, and the
mocked suites do NOT prove distributed behaviour.

## Rollback (maintenance + drain)

Use the explicit maintenance/drain mechanism — **do not rely on reconcile alone**;
reconciliation only CREATES intents, it never EXECUTES a translation. Execution
happens only through the dispatcher -> worker path, which must keep running.

1. `npm run drain -- on` — sets the shared maintenance flag. The app STOPS
   admitting new queue work (no intent, no provider call; the durable message
   marker stays `pending` for later reconciliation).
2. **KEEP the dispatcher and workers running.** They drain work already queued
   (existing intents keep dispatching and executing).
3. `npm run drain -- wait` — blocks until settled and reports `markersPending`,
   `intentsPending`, `intentsDispatched`, and BullMQ
   `waiting`/`active`/`delayed`. Confirm all are zero.
4. ONLY THEN stop workers/dispatcher (`SIGINT`/`SIGTERM` drains them), set
   `TRANSLATION_QUEUE=0` (and `SOCKET_REDIS=0`), and restart the app. Translation
   reverts to the existing in-process path; no data migration is needed.

Notes:
- Messages accepted during maintenance keep a `pending` marker; after `off`,
  reconciliation turns them into intents again.
- Do NOT drop `translation_intents` while any intent is unresolved (`pending`/
  `dispatched`): those messages could be left permanently untranslated and would
  never be redispatched. The collection is additive and safe to keep.

## Retention / cleanup

- BullMQ history: bounded by `QUEUE_RETENTION_COMPLETED` / `QUEUE_RETENTION_FAILED`.
- Intents: add a TTL index on `translation_intents.createdAt` after verification,
  e.g. `db.translation_intents.createIndex({ createdAt: 1 }, { expireAfterSeconds: 604800 })`.
  (Not created automatically — production index creation is out of scope.)

## Capacity

**Unverified.** Capacity for live voice, concurrent users, or provider throughput
has NOT been load-tested. Do not claim a specific capacity until an authorized
load test is performed against real Redis + provider credentials.

## Group turns (`GROUP_TURN` intent kind)

Group voice→text translation reuses this pipeline via a dedicated job kind.

- Intent fields: `kind:"GROUP_TURN"`, `groupId`, `turnId`, `language`,
  `revision`, `mode` (`"live"|"final"`), `attempt`.
- Dedupe key: `gt:<groupId>:<turnId>:<language>:<revision>:<mode>:<attempt>` — one
  job per required (language, revision, mode); an intentional retry uses a NEW
  `attempt` (new intent + new claim key).
- App route (queue mode) only PERSISTS intents — it never calls a provider.
- Worker (`processGroupIntent` in `worker-core.js`):
  - revalidates authoritative turn state before processing (live: turn must be
    `recording` and revision must not be stale; final: allowed after the turn
    ends),
  - atomic claim on `translations.<lang>.pendingKey` =
    `<revision>:<mode>:<attempt>` (a duplicate delivery cannot claim twice),
  - atomic commit behind the same key (a superseded/foreign attempt cannot
    overwrite newer content; a per-language failure preserves prior readable
    text),
  - publishes the turn to the personal rooms of CURRENT active members only.
- Priority: `GROUP_TURN` = 2 (between voice-final and voice-live).
- History-language generation enqueues bounded `GROUP_TURN` (final) intents; each
  is deduplicated by the same key, so it never re-translates existing text.

### Group queue — status

- Mocked coverage: `audit/groups/groups.queue.test.mjs` (intent dedupe, worker-core
  behaviour, claim/commit guards). These prove LOGIC/CONTRACT only.
- NOT yet validated: real Redis + MongoDB + BullMQ end-to-end, real provider
  calls, multi-instance delivery, and browser realtime. Keep `TRANSLATION_QUEUE`
  OFF until those integration checks pass.


