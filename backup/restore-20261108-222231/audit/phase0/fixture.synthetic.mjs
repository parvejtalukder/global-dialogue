// Synthetic (offline) fixture for validating the benchmark DRIVER.
// It fakes a receiver "DOM" with a MutationObserver-like API and commits
// messages after fixed delays, so the driver's correlation / deadline / metric
// paths are exercised WITHOUT a browser, the real app, or any network.
class FakeDom {
  constructor() {
    this.handlers = new Set();
  }
  commit(payload) {
    for (const h of Array.from(this.handlers)) h(payload);
  }
  observe(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

export function createSyntheticPair(opts = {}) {
  const {
    originalDelayMs = 120,
    translatedDelayMs = 800,
    failEvery = 0, // throw on every Nth send
    dropTranslationEvery = 0, // never commit the translation on every Nth send
  } = opts;

  const dom = new FakeDom();
  let n = 0;

  const sender = {
    async send(text, traceId) {
      n += 1;
      const idx = n;
      if (failEvery && idx % failEvery === 0) throw new Error("synthetic send failure");
      setTimeout(() => dom.commit({ kind: "original", text, traceId }), originalDelayMs);
      if (!(dropTranslationEvery && idx % dropTranslationEvery === 0)) {
        setTimeout(() => dom.commit({ kind: "translated", text: "[T]" + text, traceId }), translatedDelayMs);
      }
      return { traceId };
    },
  };

  const waitFor = (kind) => (traceId, timeoutMs) =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        off();
        clearTimeout(timer);
        resolve(outcome);
      };
      const off = dom.observe((p) => {
        if (p && p.kind === kind && p.traceId === traceId) finish({ ok: true });
      });
      const timer = setTimeout(() => finish({ ok: false, timedOut: true }), timeoutMs);
    });

  return {
    sender,
    receiver: { waitOriginal: waitFor("original"), waitTranslated: waitFor("translated") },
    dom,
  };
}
