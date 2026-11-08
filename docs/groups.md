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

- `groups`: name, description, rules, imageUrl, createdBy, memberCount, `floor`.
- `group_members`: `{ groupId, userId, role, status, joinedAt }`.
- `group_join_requests`: `{ groupId, userId, status, createdAt, decidedAt }`.
- `group_hands`: `{ groupId, userId, seq, at }` (one row per raised hand).
- `group_turns`: `{ groupId, turnId, speakerId, speakerLanguage, state,
  transcript:{ originalText, revision, transcriptRevision },
  translations:{ "<lang>": { text, revision, mode, status, pendingKey } } }`.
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
`/[id]/admins` (POST) · `/[id]/hands` (GET/POST/DELETE) · `/[id]/floor` (POST) ·
`/[id]/floor/end` · `/[id]/floor/transfer` · `/[id]/turns` (POST/GET) ·
`/[id]/turns/[turnId]` (PATCH) · `/[id]/turns/[turnId]/finalize` ·
`/[id]/turns/[turnId]/interrupt` · `/[id]/history-language`.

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

## Request limits (server-enforced)

`groupLimits.js` applies a per `(action, group, user)` sliding window in the
service: `join` 5/min, `hand` 20/min, `floor` 30/min, `update` (snapshots +
finalize) 120/min, `history` 5/min. Exceeding a limit returns HTTP 429.
**Stop/revoke (`endTurn`, `interruptTurn`) and the recording heartbeat are
deliberately NOT limited**, so an administrator can always stop a runaway turn
and a legitimate speaker can always renew its lease under load.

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

## Group request limits (shared vs process-local)

- `src/lib/server/groupLimits.js#makeGroupLimiter` is PROCESS-LOCAL: it is NOT
  deployment-wide (each app instance keeps its own buckets). This is what the
  running app uses today.
- `makeSharedGroupLimiter(getRedis)` performs atomic `INCR`+`PEXPIRE` on the
  queue Redis so independent instances enforce ONE combined budget. It is used
  when a Redis client is injected; without one it falls back to the process-local
  limiter above. Because the Next.js app deliberately does not bundle the
  queue/redis module, the app stays process-local until the Redis-based limiter is
  wired in a deployment that also validates it.
- Stop/revoke (End turn) and the recording heartbeat remain available even when a
  limit is exhausted, so moderation is never blocked.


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

