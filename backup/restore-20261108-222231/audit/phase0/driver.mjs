// Framework-agnostic two-client benchmark DRIVER (offline-validatable).
//
// Per attempt it measures, using ONE controller clock:
//   - Send -> receiver ORIGINAL-text DOM commit
//   - Send -> receiver COMPLETE-translated-text DOM commit
// and classifies each as ok | failure | timeout.
//
// Adapters (`sender`, `receiver`) provide the transport, so the SAME driver is
// exercised offline by the synthetic fixture and, in staging, by the Playwright
// adapter. `receiver.waitOriginal/waitTranslated(traceId, timeoutMs)` resolve to
// `{ ok: true }` (committed) or `{ ok: false, timedOut: boolean }`.
export async function runBenchmark({
  sender,
  receiver,
  clock,
  attempts,
  deadlineMs,
  messageFactory,
  onAttempt,
}) {
  const remaining = (t0) => Math.max(0, deadlineMs - (clock.now() - t0));

  const observe = async (wait, t0) => {
    let outcome;
    try {
      outcome = await wait();
    } catch {
      return { status: "failure", ms: null };
    }
    if (outcome && outcome.ok) return { status: "ok", ms: +(clock.now() - t0).toFixed(1) };
    return { status: outcome && outcome.timedOut ? "timeout" : "failure", ms: null };
  };

  const results = [];
  for (let i = 0; i < attempts; i++) {
    const { text, traceId } = messageFactory(i);
    const t0 = clock.now();

    let original = { status: "failure", ms: null };
    let translated = { status: "failure", ms: null };

    let sent = true;
    try {
      await sender.send(text, traceId, deadlineMs);
    } catch {
      sent = false;
    }

    if (sent) {
      original = await observe(() => receiver.waitOriginal(traceId, remaining(t0)), t0);
      translated = await observe(() => receiver.waitTranslated(traceId, remaining(t0)), t0);
    }

    const row = { i, traceId, sent, original, translated };
    results.push(row);
    if (onAttempt) onAttempt(row);
  }
  return results;
}

export function collect(results) {
  const ok = (kind) => results.filter((r) => r[kind].status === "ok").map((r) => r[kind].ms);
  const count = (kind, status) => results.filter((r) => r[kind].status === status).length;
  return {
    attempted: results.length,
    original: {
      ok: ok("original"),
      failures: count("original", "failure"),
      timeouts: count("original", "timeout"),
    },
    translated: {
      ok: ok("translated"),
      failures: count("translated", "failure"),
      timeouts: count("translated", "timeout"),
    },
  };
}
