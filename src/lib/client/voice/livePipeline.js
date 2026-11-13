// EVENT-DRIVEN P2P live translation pipeline (pure JS, dependency-injected).
//
// CONTRACT
//   - A CHANGED recognition result (including `isFinal:false`) schedules translation
//     IMMEDIATELY — there is no interval, no debounce timer, no sentence-final gate,
//     and no Stop requirement.
//   - Backpressure is explicit: at most ONE request in flight, and only the NEWEST
//     pending cumulative transcript is retained. Pending work starts as soon as the
//     active work completes (no timer), so work is never starved and no unbounded
//     backlog can build.
//   - Identity is never based on text length: content/revision identity decides whether
//     work is skipped, so a SAME-LENGTH correction is still processed.
//
// RECOGNITION ACCUMULATION
//   - `confirmed` : stable (isFinal) text only — never an unstable hypothesis.
//   - `interim`   : the current hypothesis; a new hypothesis REPLACES the previous one
//                   (never appended), so re-emitted events cannot duplicate words.
//   - Final results are identified by (generation, resultIndex): a re-emitted index is
//     ignored, while a legitimately repeated phrase (a NEW index) is preserved.
import { MAX_LIVE_TEXT, ROLLOVER_CHARS, composeCoveredWindow, planRollover } from "./pipelinePolicy.js";
import { isDuplicateFinal, joinWithoutOverlap, normalizeVoiceText, trimOverlapPrefix } from "./recognition.js";

export const MAX_LIVE_ATTEMPTS = 3;

export const createLivePipeline = (deps = {}) => {
  const apiFetch = deps.apiFetch;
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const onTranscript = deps.onTranscript || (() => {});
  const onInterim = deps.onInterim || (() => {});
  const onStatus = deps.onStatus || (() => {});
  const onAck = deps.onAck || (() => {});
  const onChunk = deps.onChunk || (() => Promise.resolve());
  const onError = deps.onError || (() => {});
  const maxAttempts = deps.maxAttempts || MAX_LIVE_ATTEMPTS;
  const rolloverChars = deps.rolloverChars || ROLLOVER_CHARS;

  let session = "";
  let generation = 0;
  let confirmed = "";
  let interim = "";
  // PROVISIONAL CARRY-OVER: when recognition is resumed inside one recording, the
  // hypothesis recognized by the PREVIOUS engine instance is kept here so continued
  // speech never loses the words that were already (unconfirmed) spoken. It is never
  // promoted to `confirmed`: it stays provisional until the engine confirms it.
  let carryover = "";
  let covered = ""; // already-covered ordered prefix (rollover) — kept for full coverage
  let seen = new Set();
  let revision = 0;
  let ackRevision = 0;
  let ackText = "";
  // Identity includes the CONFIRMED/PROVISIONAL SPLIT: a hypothesis that becomes
  // confirmed must still be submitted even when the combined text is byte-identical.
  let ackSignature = "";
  const signature = () => `${confirmed}\u0000${interim}`;
  let inFlight = false;
  let pendingDirty = false;
  let chunkIndex = 0;
  let chunkWork = new Set();
  let retryTimer = null;
  let backoffUntil = 0;
  let stopped = true;
  let sends = 0;
  let lastOutcome = "idle";
  // Count of re-delivered / overlapping results that were DROPPED instead of duplicated.
  // Mobile engines re-emit finals after an internal restart; this is the observable proof
  // that the CONTENT-level guard (not the volatile index/instance key) caught them.
  let replayed = 0;
  // ---- SEND / FINALIZATION HANDOFF ---------------------------------------------------
  // draining: capture has been stopped by the Send trigger, but results the engine DRAINS
  //           on the way out (the last recognized phrase) are still accumulated, so the
  //           locked transcript is the COMPLETE source transcript. No new provider work is
  //           scheduled while draining - the final request carries the locked transcript.
  // locked:   the transcript is frozen. Nothing after this point may mutate what was sent,
  //           so a late or re-emitted result can never rewrite the submitted source.
  let draining = false;
  let locked = false;

  // PROVISIONAL / HYPOTHESIS TEXT - overlap-aware APPEND. `interim` is already trimmed
  // against everything accepted so far (see pushEvent) and `carryover` holds the hypothesis
  // of the PREVIOUS engine instance, so a phrase re-recognized after a mobile restart can
  // never appear twice.
  const provisionalText = () => trimOverlapPrefix(confirmed, joinWithoutOverlap(carryover, interim));
  const combined = () => composeCoveredWindow({ confirmed, interim: provisionalText() });
  const isBound = (bSession, bGen) => !stopped && bSession === session && bGen === generation;

  const begin = ({ sessionId, gen }) => {
    session = String(sessionId || "");
    generation = Number(gen) || 0;
    confirmed = "";
    interim = "";
    carryover = "";
    covered = "";
    seen = new Set();
    revision = 0;
    ackRevision = 0;
    ackText = "";
    ackSignature = "";
    inFlight = false;
    pendingDirty = false;
    chunkIndex = 0;
    chunkWork = new Set();
    backoffUntil = 0;
    stopped = false;
    sends = 0;
    lastOutcome = "idle";
    replayed = 0;
    draining = false;
    locked = false;
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
  };

  // ---- the ONE scheduling decision -------------------------------------------------
  const schedule = () => {
    if (stopped || !session) return;
    const text = combined();
    if (!text) return;
    // Content/revision identity — NOT length: an identical resend is skipped, a
    // same-length correction is not.
    // Content/revision identity — NOT length: an identical resend is skipped, a
    // same-length correction is not, and a confirmed/provisional change always submits.
    if (signature() === ackSignature && !pendingDirty) return;
    if (inFlight) {
      pendingDirty = true; // retain ONLY the newest pending cumulative transcript
      return;
    }
    void run({ text, provisional: provisionalText() });
  };

  const run = async (job) => {
    inFlight = true;
    const bSession = session;
    const bGen = generation;
    let ok = false;
    for (let attempt = 0; attempt < maxAttempts && !stopped; attempt += 1) {
      const rev = ++revision;
      try {
        await apiFetch({
          path: `/messages/live/${encodeURIComponent(bSession)}`,
          method: "PATCH",
          body: JSON.stringify({
            revision: rev,
            originalText: confirmed,
            // The unstable hypothesis travels SEPARATELY, so the server can never
            // mistake it for confirmed recognition.
            provisionalText: job.provisional || "",
          }),
        });
        if (!isBound(bSession, bGen)) return; // a new recording replaced us
        ackRevision = rev;
        ackText = job.text;
        ackSignature = signature();
        ok = true;
        lastOutcome = "ack";
        onAck({ revision: rev, text: job.text, attempt });
        break;
      } catch (error) {
        if (!isBound(bSession, bGen)) return; // validate identity AFTER the await
        const status = error && error.status;
        // HTTP 429 = provider backpressure: wait the bounded Retry-After before the next
        // attempt / pending work. Never a per-word retry storm.
        if (status === 429) {
          const wait = Math.min(2000, Number(error.retryAfterMs) || 800);
          backoffUntil = now() + wait;
          lastOutcome = "backpressure";
          onStatus("backpressure", { waitMs: wait });
        }
        const retryable = status == null || status >= 500 || status === 429;
        if (!retryable || attempt === maxAttempts - 1) {
          lastOutcome = "failed";
          onError(error);
          break;
        }
        // Honour the provider's backpressure window BEFORE retrying (bounded).
        const waitFor = Math.max(0, backoffUntil - now());
        if (waitFor > 0) {
          onStatus("retry_scheduled", { waitMs: waitFor });
          await waitForMs(waitFor);
          if (!isBound(bSession, bGen)) return;
        }
      }
    }
    inFlight = false;
    sends += 1;
    if (!isBound(bSession, bGen)) return;
    // Start the newest pending work IMMEDIATELY (no timer) when active work completes.
    drain();
    if (!ok && lastOutcome === "failed") onStatus("degraded", {});
  };

  // Bounded wait helper (uses the injected timer factory only — never a busy loop).
  const waitForMs = (ms) =>
    new Promise((resolve) => {
      retryTimer = setTimer(() => {
        retryTimer = null;
        resolve();
      }, ms);
    });

  const drain = () => {
    if (stopped || inFlight || !pendingDirty) return;
    pendingDirty = false;
    const text = combined();
    if (!text || text === ackText) return;
    const wait = backoffUntil - now();
    if (wait > 0) {
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = setTimer(() => {
        retryTimer = null;
        drain();
      }, wait);
      return;
    }
    void run({ text, provisional: provisionalText() });
  };


  // Bounded, SIZE-triggered rollover. NOT sentence/punctuation triggered: it exists only
  // so indefinite speech keeps updating the receiver without the transcript being
  // silently cut. The closed prefix is translated once, in order (never duplicated).
  const rollover = () => {
    const plan = planRollover({ confirmed, interim, maxChars: rolloverChars });
    if (!plan) return;
    covered = joinWithoutOverlap(covered, plan.closed);
    confirmed = plan.rest;
    const work = Promise.resolve(
      onChunk({ index: chunkIndex, text: plan.closed, context: covered.slice(-600) })
    ).catch((error) => {
      // A failed closed-prefix translation is surfaced, never silently dropped.
      lastOutcome = "chunk_failed";
      onError(error);
    });
    chunkIndex += 1;
    chunkWork.add(work);
    void work.finally(() => chunkWork.delete(work));
    if (plan.closed.length > MAX_LIVE_TEXT) onStatus("transcript_capped", { chars: plan.closed.length });
  };

  // ---- recognition input -----------------------------------------------------------
  const pushEvent = ({ gen, finals = [], hypothesis = "", instance = 0 } = {}) => {
    if (stopped || locked) return { changed: false };
    if (gen != null && Number(gen) !== generation) return { changed: false, stale: true };
    let changed = false;
    for (const f of finals) {
      // CHEAP FIRST FILTER - keyed by (generation, recognizer instance, result index):
      // an exactly re-emitted event is skipped without touching the text at all.
      const key = `${generation}:${instance}:${f.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const clean = normalizeVoiceText(f.text);
      if (!clean) continue; // a blank result carries no content
      // CONTENT-LEVEL GUARD (the one that actually fixes mobile). Index and instance
      // numbers change on every restart/re-index while the WORDS stay the same, so
      // identity-based bookkeeping alone cannot see the duplicate: compare the words
      // against everything already accepted (covered prefix + confirmed text).
      const baseline = fullText();
      if (isDuplicateFinal(baseline, clean)) {
        replayed += 1; // pure re-delivery: drop it, never append
        continue;
      }
      const addition = trimOverlapPrefix(baseline, clean);
      if (!addition) {
        replayed += 1; // nothing new survived the overlap trim
        continue;
      }
      confirmed = confirmed ? `${confirmed} ${addition}` : addition;
      changed = true;
    }
    // The hypothesis REPLACES the previous hypothesis (a revision, not an append). It is
    // trimmed against everything already accepted, so an interim that re-echoes a phrase
    // the engine has already confirmed collapses to its genuinely new words instead of
    // showing the confirmed phrase twice (confirmed + provisional).
    const nextHypothesis = trimOverlapPrefix(fullText(), normalizeVoiceText(hypothesis));
    if (nextHypothesis !== interim) {
      interim = nextHypothesis;
      changed = true;
    }
    if (!changed) return { changed: false }; // unchanged content: no request, no timer
    onTranscript(confirmed);
    onInterim(interim);
    // While draining (Send already pressed) the drained results JOIN the transcript that is
    // about to be locked - no rollover, no scheduling: the final request carries this text.
    if (draining) return { changed: true, drained: true };
    rollover();
    schedule(); // EVENT-DRIVEN: no timer, no interval, no sentence gate
    return { changed: true };
  };

  // Stop issuing new work. The server already holds the newest hypothesis because every
  // change was sent event-driven — nothing is silently discarded here.
  // SEND step 1 - STOP SCHEDULING, KEEP ACCUMULATING.
  // Called the moment Send/Stop is pressed: no newer cumulative PATCH is started (the final
  // request supersedes it) and no rollover chunk is dispatched, but the recognizer's DRAINED
  // results still land in `confirmed`/`interim`, so nothing recognized is lost.
  const beginDrain = () => {
    if (locked) return false;
    draining = true;
    pendingDirty = false;
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
    return true;
  };

  // SEND step 2 - LOCK IN THE COMPLETE SOURCE TRANSCRIPT.
  // Returns the immutable snapshot the caller hands to the translation/submission API, and
  // freezes the buffer: any later pushEvent is ignored, so the text that was submitted can
  // never be rewritten by a late or re-emitted recognition result.
  const lock = () => {
    draining = false;
    locked = true;
    stopped = true;
    pendingDirty = false;
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
    return {
      originalText: fullText(),
      provisionalText: provisionalText(),
      revision,
      confirmed,
      covered,
      interim,
      lockedAt: now(),
    };
  };

  const stop = () => {
    stopped = true;
    draining = false;
    pendingDirty = false;
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
  };

  // Called by the controller right before resuming recognition: the current hypothesis
  // becomes a carried provisional prefix so continued speech cannot lose it.
  const carryHypothesis = () => {
    const text = normalizeVoiceText(interim);
    interim = "";
    // Overlap-aware: if the resumed engine instance re-recognizes the carried phrase, the
    // repeated words are TRIMMED instead of concatenated.
    if (text) carryover = joinWithoutOverlap(carryover, text);
    return carryover;
  };

  const fullText = () => joinWithoutOverlap(covered, confirmed);

  return {
    begin,
    pushEvent,
    stop,
    beginDrain,
    lock,
    schedule,
    carryHypothesis,
    provisionalText,
    fullText,
    combinedText: () => (provisionalText() ? joinWithoutOverlap(fullText(), provisionalText()) : fullText()),
    // Bounded wait hook for finalization: never indefinite, never silent.
    settled: () => Promise.all([...chunkWork]),
    snapshot: () => ({
      session,
      generation,
      revision,
      ackRevision,
      ackText,
      inFlight,
      pending: pendingDirty,
      confirmed,
      interim,
      carryover,
      provisional: provisionalText(),
      covered,
      chunkIndex,
      sends,
      replayed,
      stopped,
      draining,
      locked,
      lastOutcome,
    }),
  };
};

