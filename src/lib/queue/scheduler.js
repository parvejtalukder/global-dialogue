// Execution-time scheduling fairness.
//
// Priority alone starves ordinary text under sustained higher-priority traffic,
// because BullMQ priority is fixed at enqueue time. Two mechanisms bound it:
//   1. AGING — a waiting job's precedence rises one step per `agingStepMs`, so
//      text that keeps waiting eventually outranks fresh finalizations (a
//      bounded-wait guarantee).
//   2. Class-reserved worker slots (see leases.js) — at least
//      `QUEUE_RESERVED_FOR_TEXT` execution slots are always available to non-high
//      work regardless of how many final jobs are arriving.
import { JOB_KIND } from "./intents.js";

// Lower number = processed first (1 is highest).
export const BASE_PRIORITY = {
  [JOB_KIND.VOICE_FINAL]: 1,
  [JOB_KIND.RETRY]: 2,
  [JOB_KIND.VOICE_LIVE]: 5,
  [JOB_KIND.TEXT]: 10,
};

export const isHighKind = (kind) =>
  kind === JOB_KIND.VOICE_FINAL || kind === JOB_KIND.RETRY;

// Aging: raise precedence by one step per interval waited, clamped to >= 1.
export const effectivePriority = (
  kind,
  ageMs,
  { agingStepMs = 30000, maxBoost = 9 } = {}
) => {
  const base = BASE_PRIORITY[kind] ?? 10;
  const boost = Math.min(maxBoost, Math.floor(Math.max(0, ageMs) / agingStepMs));
  return Math.max(1, base - boost);
};

export const ageOf = (intent, nowMs) => {
  const created = intent && intent.createdAt ? new Date(intent.createdAt).getTime() : nowMs;
  return Math.max(0, nowMs - created);
};

// Weighted round-robin ordering across classes for one dispatch batch, so no
// single class can dominate the order even before aging is applied.
export const weightedOrder = (
  intents,
  weights = { TEXT: 2, VOICE_LIVE: 1, VOICE_FINAL: 2, RETRY: 2 }
) => {
  const byKind = new Map();
  for (const intent of intents) {
    const list = byKind.get(intent.kind) || [];
    list.push(intent);
    byKind.set(intent.kind, list);
  }
  for (const list of byKind.values()) {
    list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }
  const order = [];
  let remaining = intents.length;
  const kinds = [...byKind.keys()];
  while (remaining > 0) {
    let progressed = false;
    for (const kind of kinds) {
      const list = byKind.get(kind);
      const take = Math.min(weights[kind] ?? 1, list.length);
      for (let n = 0; n < take; n++) {
        order.push(list.shift());
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return order;
};
