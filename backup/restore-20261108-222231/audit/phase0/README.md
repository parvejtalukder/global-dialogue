# Phase 0 — Messaging / Translation Audit Harness (preparation only)

Offline & isolated. No production data, no external services, no auth changes,
no dependency installed.

## Status of each piece (do NOT mark unrun pieces as done)
| Piece | Status |
| --- | --- |
| `races.test.mjs` (bug reproduction) | COMPLETE — runs offline, 5/5 pass (asserts CURRENT bugs) |
| `report.mjs` (percentiles; failures/timeouts separate) | COMPLETE |
| `driver.mjs` + `fixture.synthetic.mjs` + `run-synthetic.mjs` | COMPLETE — driver validated OFFLINE vs a synthetic fixture |
| `benchmark.staging.mjs` (real two-browser driver) | IMPLEMENTED but **BLOCKED** (needs authorization + staging config + `playwright`) |
| `src/lib/server/trace.js` + wiring into the send route | stage instrumentation, **default OFF** |

## Execution source — which tests run REAL code vs a MIRROR
- **Actual source (extracted verbatim):** T1, T2, T2b — they run the real
  `uniqueMessages` / `mergeMessages` from `src/hooks/useChat.js:10-20, :23-39`.
- **Mirror (limitation):** T3, T4 — the effect reducers (`handleMessageTranslated`
  `:114-130`, conversation-preview patch `:132-150`, `loadConversations` `:70-73`)
  are not exported, so they are copied verbatim.
- These are **bug-reproduction** checks; do not turn them into "fixed" assertions
  until Phase 1 actually corrects and re-tests them.

## Benchmark driver
- `driver.mjs` — transport-agnostic. Per attempt, ONE controller clock measures
  Send -> receiver **ORIGINAL** DOM commit and Send -> receiver **COMPLETE
  translated** DOM commit; classifies ok | failure | timeout.
- `fixture.synthetic.mjs` — fake receiver DOM (MutationObserver-like) + delayed
  commits, so the driver is validated **offline**.
- `run-synthetic.mjs` — prints **"SYNTHETIC HARNESS VALIDATION — NOT application
  latency"**. It is a driver self-test, not a measurement of the app.
- `benchmark.staging.mjs` — the REAL Playwright adapter. Report **BLOCKED** unless
  authorization + config + dependency are all present.

## Authorization vs configuration (kept separate)
- **Execution authorization:** `RUN_STAGING_BENCHMARK=1` (explicit).
- **Configuration:** `STAGING_BASE_URL`, `STAGING_USER_A_EMAIL/PASSWORD`,
  `STAGING_USER_B_EMAIL/PASSWORD` (staging only; refused if it looks like prod).
- **Dependency:** `playwright` (not installed). Missing any -> **BLOCKED**.
- Credentials are supplied via env only, never chat.

## Instrumentation (default OFF — `AUDIT_TRACE=1`)
Wired server stages in `src/app/api/messages/send/[id]/route.js`:
`auth`, `db_connect`, `db_sender`, `db_receiver`, `db_insert`, `emit_new`,
`response` (request span) and `provider_start`, `provider_done`, `db_update`,
`emit_translated` (translation span, correlated by a shared trace id).
**Still UNINSTRUMENTED (client-side / not visible to the server):** token
acquisition, network transport, socket receipt, receiver render/paint.

## Latency: N = 0 (no measurement yet)
No end-to-end samples exist; p50/p95/p99 unavailable. The correctness checks and
the synthetic validation are NOT application latency.

## Staging benchmark procedure (when a safe staging env + `playwright` exist)
1. One controller process, ONE monotonic clock (`performance.now()`).
2. `t0` = Send dispatch (click, overhead noted). `t1` = receiver **complete
   translated** DOM commit; `Δ = t1 - t0`. `DOM commit != browser paint`.
3. Report observation overhead separately; NEVER claim the observation interval
   is a hard upper bound on overhead.
4. Keep two metrics separate: Send -> receiver **original** commit, and Send ->
   receiver **complete translated** commit (streaming first-token does not count).
5. Do not subtract unsynchronized browser clocks; do not use
   `createdAt`/`updatedAt` as end-to-end timing.
6. Report N, nearest-rank p50/p95/p99 (successful-only), **failures and timeouts
   as separate counts**, and % translated within 2s over ALL attempted sends.
   Flag small-sample p99 as unstable. Split warm/cold, same/cross-language,
   length buckets, concurrency, connected/reconnecting receiver.

## Remaining (staging) requirements
1. Install `playwright` (harness-only) — **requires explicit approval**.
2. A staging deployment + staging DB seeded with two test users.
3. Confirm the staging-specific selectors: the A<->B conversation URL and the
   **translated observable** (the current `waitTranslated` is a placeholder that
   must be replaced with the real translated-text signal).
4. Authorization + credential env vars (never chat).
