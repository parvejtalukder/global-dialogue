# Realtime on Vercel

## What Vercel actually supports (from the official docs)

- WebSockets are served by **Vercel Functions**; a connection is **pinned to one
  Function instance** for its lifetime. Fluid compute is required. Cross-instance
  messaging is **not** automatic.
- **Next.js exposes no API for handling WebSocket upgrades.** The documented
  workaround is `upgradeWebSocket()` from **`@vercel/functions` >= 3.10.0** inside a
  route handler (`export async function GET() { return upgradeWebSocket(...) }`).
- Function duration: `export const maxDuration` **must be a static literal** (or
  `vercel.json` `functions` globs). Default max 300s; **800s** generally available on
  Pro/Enterprise; 1800s in beta. A function is terminated at its maximum duration.
- Because a serverless response ends the invocation, **un-awaited background work is
  not durable** — "await a promise" is not a queue guarantee.

## Consequence for THIS project

`server.mjs` runs a long-lived **Socket.IO** server and shares it with route
handlers through a process-global (`getIO()`). That cannot be deployed on Vercel,
and a Socket.IO client cannot talk to a raw `upgradeWebSocket()` endpoint. So:

- **Local dev / self-hosted (`npm run dev`)** keeps Socket.IO exactly as before.
- **Vercel** uses the raw-WebSocket endpoint `/api/realtime` behind the *same*
  event vocabulary, selected by `NEXT_PUBLIC_REALTIME_TRANSPORT=ws`.

## Implemented (this repo)

- Dependencies are REAL (no variable/masked imports): `@vercel/functions@^3.11.0`
  and `redis@^4.7.1` are declared runtime dependencies.
- `src/app/api/realtime/route.js` — authenticated raw-WebSocket endpoint
  (`upgradeWebSocket`, token verified server-side, `group:join` membership
  authorization mirroring `server.mjs`, heartbeat, `maxDuration = 60`).
  On a runtime WITHOUT upgrade support it returns a clean **501 JSON**
  (`realtime_runtime_unsupported`) — previously an unhandled 500 + stack trace.
- `src/lib/realtime/*` — `rooms` (naming + authorization), `registry`
  (per-instance socket/room index), `bus` (local delivery, optional cross-instance
  publish, `REVOKE_EVENT`, `publishWithStatus`, `isCrossInstance`, subscription flag).
- **Publisher vs subscriber split** — `ensureRealtime()` (publisher only) runs at
  module load from `server/socket.js`, so EVERY emitting instance can publish
  BEFORE it emits; `ensureRealtimeSubscriber()` runs only in `/api/realtime`,
  i.e. only connection-serving instances subscribe. Initialization is shared
  across concurrent cold-start requests.
- **Accurate delivery reporting** — `getIO()`'s facade returns
  `{ delivered, crossInstance }` and `describeDelivery()` normalizes it for both
  transports. `POST /api/messages/send/:id` now returns a `delivery` object instead
  of silently succeeding when cross-instance delivery is unavailable.
- **Protocol compatibility** — the worker's `emitToRooms` publishes on the SAME
  channel/format as the bus (`REALTIME_CHANNEL`, `{event,payload,rooms}`), because a
  Socket.IO Redis emitter does NOT publish anything this bus understands. It also
  uses the Socket.IO emitter when that optional package is present, and REPORTS
  which path succeeded.
- **Bounded catch-up** — group: `(updatedAt,_id)` cursor that also recovers UPDATES
  to existing turns, with `nextCursor`/`hasMore` pagination; DM:
  `(updatedAt,_id)` cursor + tie-breaker + pagination.
- **Member removal across instances** — `revokeSocketAccess` publishes a revoke so
  every instance drops the user from `group:<id>`.
- **Shared group limits** — `groupsFactory` now uses the Redis-backed
  `makeSharedGroupLimiter` (falling back to process-local when Redis is absent).


## Required Vercel configuration

| Item | Value |
| --- | --- |
| `NEXT_PUBLIC_REALTIME_TRANSPORT` | `ws` |
| `NEXT_PUBLIC_SOCKET_URL` | external realtime origin (if not same-origin) |
| `NEXT_PUBLIC_REALTIME_PATH` | `/api/realtime` (default) |
| `REALTIME_BUS` | `redis` for cross-instance (needs `REDIS_URL` + `redis` package) |
| `REDIS_URL` | TCP/TLS Redis endpoint |
| dependency | `@vercel/functions` (>= 3.10.0) |
| project | Fluid compute enabled; `maxDuration` within the plan limit |

## NOT tested / known limits

- No deployment was performed; nothing here is verified on a real Vercel project.
- `@vercel/functions` is **not installed** in this repo, so `/api/realtime` returns
  501 locally — the endpoint's upgrade path is unexercised.
- Cross-instance delivery was verified only with a mocked publisher (no real Redis).
- `redis` is not installed, so `REALTIME_BUS=redis` logs and falls back to in-process.
