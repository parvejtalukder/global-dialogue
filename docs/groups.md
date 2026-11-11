# Moderated Multilingual Groups

Voice-to-translated-text groups with server-authoritative floor control. Direct
messages are untouched; group events are isolated from direct-message events.

## Roles (authoritative)

- System admin = `users.role === "admin"` (read from the DB only — never from a
  client flag, cookie, header, or hardcoded email).
- Group admin = active `group_members.role === "groupAdmin"`.
- Only system admins create groups, approve/reject join requests, and grant or
  revoke group-admin roles. Group admins manage turns and remove ordinary
  members, but can never act on equal/higher privilege (system admins included).

## Collections & lifecycle

- `groups`: name, description, rules, imageUrl, createdBy, memberCount, `floor`,
  `turnLimitMs` (per-turn duration cap; `0` = off).
- `group_members`: `{ groupId, userId, role, status, joinedAt }`.
- `group_join_requests`: `{ groupId, userId, status, createdAt, decidedAt }`.
- `group_hands`: `{ groupId, userId, seq, at }` (one row per raised hand).
- `group_turns`: `{ groupId, turnId, speakerId, speakerLanguage, state,
  transcript:{ originalText, revision, transcriptRevision },
  translations:{ "<lang>": { text, revision, mode, status, pendingKey } },
  startedAt, turnDeadlineAt, finalizeReason }`.
- `counters`: `{ _id: "group:<id>:turn" | "group:<id>:hand", seq }`.

Lifecycle: pending → approved/rejected (re-requestable) → active → left/removed.
Turns: idle → granted → recording → final (or failed). `turnId` is monotonic per
group; older turn ids can never affect a newer speaker.

## Realtime

Room `group:<id>`. Subscription is authorized server-side on `group:join` (see
`server.mjs`). Events: `groupFloor`, `groupHands`, `groupTurn`, `groupMembership`,
`groupJoinRequest`. Removing/leaving a member calls
`io.in("user:<id>").socketsLeave("group:<id>")`, so access is revoked on ACTIVE
connections, not just in the UI.

## API (all server-authorized)

`/api/groups` (POST create, GET discover) · `/api/groups/[id]` (GET/PATCH) ·
`/[id]/join-requests` (POST, GET) · `/[id]/join-requests/[reqId]` (POST) ·
`/[id]/leave` · `/[id]/members` (GET) · `/[id]/members/[userId]` (DELETE) ·
`/[id]/admins` (POST) · `/[id]/hands` (GET/POST/DELETE) · `/[id]/hands/clear`
(POST, admin) · `/[id]/hands/[userId]` (DELETE, admin) · `/[id]/turn-limit`
(POST, admin) · `/[id]/floor` (POST) ·
`/[id]/floor/end` · `/[id]/floor/transfer` · `/[id]/turns` (POST/GET) ·
`/[id]/turns/[turnId]` (PATCH) · `/[id]/turns/[turnId]/finalize` ·
`/[id]/turns/[turnId]/interrupt` · `/[id]/history-language` (called automatically by the
client when a room is opened, or when the profile language changes).

## Indexes (create in a maintenance window; NOT during development)

```js
db.group_members.createIndex({ groupId: 1, userId: 1 }, { unique: true });
db.group_members.createIndex({ userId: 1, status: 1 });
db.group_join_requests.createIndex({ groupId: 1, userId: 1 }, { unique: true });
db.group_join_requests.createIndex({ groupId: 1, status: 1 });
db.group_hands.createIndex({ groupId: 1, userId: 1 }, { unique: true });
db.group_hands.createIndex({ groupId: 1, seq: 1 });
db.group_turns.createIndex({ groupId: 1, turnId: 1 }, { unique: true });
db.group_turns.createIndex({ groupId: 1, state: 1, updatedAt: 1 });
db.groups.createIndex({ createdAt: 1 });
```

## Abuse bounds

`MAX_NAME` 80 · `MAX_DESC` 500 · `MAX_RULES` 4000 · transcript capped at 4000 chars
(`MAX_TRANSCRIPT`) · one hand per member · one floor per group · translation work is
deduped per `(language, revision, mode)` and history generation is bounded
(`generateHistoryLanguage` limit). Translation reuses the existing
`translateText` path — no infrastructure change, no queue enablement.

## Deployment notes / blockers

- Cross-instance group delivery needs the Socket.IO Redis adapter
  (`SOCKET_REDIS=1` + `REDIS_URL`); without it, events are per-instance only.
  `getIO()` is process-local, so multi-instance fan-out is a deployment
  requirement, not a code gap.
- A system admin must exist (`users.role = "admin"`) before any group can be
  created.
- No new provider/storage dependency was added.

## Request limits: NONE for group actions (deliberate)

Group actions are **not rate limited**. The per-`(action, group, user)` sliding windows
(`join`/`hand`/`floor`/`update`/`history`) and their Redis-backed shared variant were
**removed**, so no group route can answer **429** and no room action waits on a request
count: joining, hand raising, floor changes, transcript updates and history backfills all
execute immediately on the click.

- Removed: `src/lib/server/groupLimits.js`, the `rateLimit`/`enforceLimit` seam in
  `src/lib/server/groups.js`, the `makeSharedGroupLimiter` wiring in `groupsFactory.js`,
  and the `getSharedRedisClient` accessor it used.
- Contract test: `audit/groups/groups.unrestricted.test.mjs` fires bursts LARGER than
  every budget that used to exist (30 joins, 50 hand raises, 200 snapshots, 20 history
  backfills, 40 moderation calls, 35 floor grants) and asserts **zero** 429s while the
  real work still happens on each call.
- Domain refusals are unchanged and are **not** throttling: a turn held by someone else
  (409), a revoked/expired speaking turn (403), an out-of-order revision, or an expired
  grant still answer as before.
- Abuse protection for these endpoints, if it is ever needed, belongs at the platform
  edge (reverse proxy / WAF) rather than inside the room workflow. Note that the
  *message/voice* endpoints still use `src/lib/server/request-limit.js` — that limiter is
  unrelated to groups and was left untouched.

## Speaking lease / heartbeat

- `grantFloor` records `grantDeadlineAt` (20s). A grant that is never started is
  auto-released by `recoverStale` (granted-but-not-started).
- `startRecording` refuses a grant past its deadline (409), sets
  `floor.leaseExpiresAt` and creates the turn with the same lease.
- `POST /api/groups/[id]/turns/[turnId]/heartbeat` renews the lease ONLY for the
  current authorized turn/session (revoked / removed / transferred -> 403). The
  client sends it every 7s while recording; transcripts renew it too.
- Because the heartbeat is independent of transcript changes, brief silence is
  NOT treated as a disconnect. `recoverStale` releases a recording turn only when
  its lease has expired (or a grant passed its deadline).

## Turn time limit (moderation cap)

- `groups.turnLimitMs` is the per-turn duration cap; `0` disables it. It is set by a
  **group admin** (`POST /[id]/turn-limit`) and clamped server-side to
  `TURN_LIMIT_MIN_MS` (15 s) … `TURN_LIMIT_MAX_MS` (30 min). Invalid values → 400;
  a non-admin → 403.
- The deadline (`floor.turnDeadlineAt`, mirrored on the turn) is FIXED when
  `startRecording` runs — a heartbeat renews the lease but can never extend the
  deadline. A grant carries no deadline; the clock starts with recording.
- Expiry is **lazy**: the app has no scheduler, so any touching request
  (`snapshot`, `heartbeat`, `finalizeTurn`, `raiseHand`, `grantFloor`, `getGroup`,
  and an explicit `recoverStale` sweep) auto-finalizes an over-time turn
  (`state: "final"`, `finalizeReason: "time_limit"`), clears the floor, lowers the
  speaker's hand and emits `groupFloor` with reason `time_limit` — which is what
  makes the speaker's client stop its microphone. Transcript writes after the
  deadline are refused with 409 and are never persisted.
- A new limit applies from the NEXT turn (nobody is cut off mid-sentence), but
  switching the cap OFF clears a RUNNING deadline immediately.
- Admin hand-queue overrides: `DELETE /[id]/hands/[userId]` drops one member
  (400 if they hold the floor — end the turn instead), `POST /[id]/hands/clear`
  empties the queue. Both require `requireGroupAdmin`, are rate-limited with the
  `floor` bucket, are idempotent (`{ removed: false|0 }`) and never affect the
  current turn.

## Unique indexes: preflight + integration proof

Mocked tests do NOT prove unique-index duplicate prevention. Use:

- `npm run indexes:preflight` (read-only): compares the live DB against
  `GROUP_INDEX_PLAN` and reports MISSING / non-unique indexes. `scripts/verify-indexes.mjs`.
- `npm run test:groups:integration` (BLOCKED without infra): against a real
  MongoDB it creates the unique indexes in an isolated DB and proves that
  duplicate + concurrent inserts are rejected (error 11000).

Create the indexes manually in a maintenance window; this project does NOT
create or drop production indexes.

## Translation execution path (groups)

- DIRECT mode (`TRANSLATION_QUEUE` off — the configured default): group
  translation goes through the shared runner (`translationPath.js`) which calls
  the same `translateText` used by direct-message voice. One translation per
  `(language, revision, mode)`, shared across members with that language.
- QUEUE mode (`TRANSLATION_QUEUE=1`): the app route NEVER calls a provider. Each
  required language produces a durable `GROUP_TURN` intent
  (`(group, turn, language, revision, mode, attempt)`); the dispatcher moves it to
  BullMQ and the worker translates it out-of-band through the shared global gate.
  The worker:
  1. revalidates the authoritative turn state BEFORE processing — LIVE content is
     only translated while the turn is still `recording` and only for the current
     (or newer) accepted revision; FINAL content is allowed even after the turn
     has ended (already-accepted content is never rejected),
  2. claims each `(language, revision, mode, attempt)` atomically so a duplicate
     delivery cannot translate twice,
  3. commits behind the same claim key, so a stale/foreign attempt can never
     overwrite newer content, and a per-language failure preserves the previously
     readable translation,
  4. publishes the turn ONLY to the personal rooms of CURRENT active members
     (`user:<memberId>`), never to the (possibly stale) group room — removed /
     unauthorized members receive no protected content.
- An explicit retry uses a NEW `attempt` identity (new intent + new claim key);
  identical deliveries are deduplicated by the intent key.
- Response shape / attempt ownership is documented in `docs/translation-queue.md`.

## Reader language (locked to the member's profile)

A room renders in the member's SAVED PROFILE language (`users.language`). There is NO
in-room language selector: the client never sends a reader language, and
`resolveReaderLanguage({ profile })` (`src/lib/client/groupLanguage.js`) ignores any
override by contract, so the DB profile is the single source of truth. The same profile
language drives speech recognition (`toSpeechLocale`), so the read side and the speak
side cannot disagree.

- The open room re-locks whenever `dbUser.language` changes (e.g. after the profile
  popup, which reloads the page) and re-prepares the transcript in the new language. A
  resync to the language already in use is skipped by `shouldRequestHistory`.
- Older turns may predate the member's language, so opening a room automatically calls
  `POST /api/groups/[id]/history-language` for the profile language. `open()` passes an
  explicit empty "previous" language: it has just recorded that same value, so the no-op
  guard would otherwise suppress the very first backfill.
- The request is only made when the loaded transcript contains at least one FINAL turn
  (`hasHistoryToPrepare`): a fresh, empty, or not-yet-finalized room has nothing to
  backfill, so opening it spends none of the strict `history` rate limit (5/min) — the
  source of 429s on new rooms. A turn spoken later is translated for every required
  language by its own finalize pass, so it never relies on this backfill.
- Backfill stays bounded: `READER_HISTORY_LIMIT` (20) turns per request, at most
  `READER_HISTORY_MAX_PAGES` (2) requests per open/resync, inside the server's `history`
  rate limit (5/min). A failure is NON-FATAL: the member keeps reading the source text of
  turns that have no translation yet.
- The refreshed transcript is always MERGEd (`mergeTurns`), never replaced, so live
  `groupTurn` events, the languages already held in state, and the reconnect cursor all
  survive.
- A missing profile language falls back to `en` defensively (the product does not let a
  member into chat without one).
- Feedback stays minimal: a header spinner while preparation runs, plus a status strip
  reporting how many older turns were prepared.

## System-admin recognition (roles)

- The authoritative role lives ONLY in the database (`users.role === "admin"`) and
  is read server-side (`src/lib/server/roles.js#isSystemAdmin`). It is never
  inferred from a client flag, cookie, header, hardcoded email, or Firebase claim.
- `/api/users/me` returns the FULL profile document (no projection strips `role`),
  so the client sees the role. The client reads BOTH shapes via
  `src/lib/client/roles.js#isSystemAdminUser` (`user.role` OR `user.dbUser.role`),
  so a transiently-missing profile cannot hide an existing admin.
- System-admin controls (create group; open any group even without membership;
  approve/reject joins; assign/revoke group-admin) are gated on that role.
  System-admin permissions are DISTINCT from group-admin permissions: a group
  admin may moderate the floor (grant/end/transfer) but CANNOT approve joins or
  assign group-admins (server returns 403).

## Group request limits: removed

- There are **no per-action group budgets** any more: `src/lib/server/groupLimits.js`
  (process-local sliding windows AND the Redis-backed `makeSharedGroupLimiter`) was
  deleted, so the group service has no limiter seam at all and cannot return 429. See
  "Request limits: NONE for group actions" above for the contract test.
- The /api groups path therefore also no longer touches Redis for limiting; the remaining
  Redis use is realtime fan-out (`vercel-realtime.md`) and the translation queue.
- Stop/revoke (End turn, interrupt) and the recording heartbeat behave as before — they
  were never limited.


## Vercel deployment — SEPARATE from local completeness

Local completeness does NOT imply Vercel deployment. A Redis adapter alone is
insufficient. Remaining deployment work:

1. `server.mjs` + process-global `getIO()` do not deploy on Vercel. WebSockets
   would need `@vercel/functions` `upgradeWebSocket()` (or an external realtime
   provider); a WebSocket connection is pinned to one function instance.
2. The group BullMQ worker / dispatcher are long-lived processes; on Vercel they
   must run as **Daemons** (container images) or be replaced by **Vercel Queues**.
3. The app's `npm run dev`/`start` (custom server) are not used by Vercel's
   `next build`; env vars must be set in the project (not `--env-file`).
4. Redis must be a TCP/TLS endpoint (not an HTTP-only proxy) if the queue is used.
5. Cross-instance Socket.IO fan-out needs the Redis adapter (`SOCKET_REDIS=1`).

Group actions themselves are server-authorized from the database, so they are
correct per-request; the deployment gaps above are about realtime transport and
long-running workers only.

