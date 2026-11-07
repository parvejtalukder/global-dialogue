// Offline validation of the benchmark DRIVER against the synthetic fixture.
// RESULTS ARE SYNTHETIC HARNESS VALIDATION — they are NOT application latency.
import { runBenchmark, collect } from "./driver.mjs";
import { createSyntheticPair } from "./fixture.synthetic.mjs";
import { summarize } from "./report.mjs";

const clock = { now: () => globalThis.performance?.now?.() ?? Date.now() };
const attempts = 40;
const deadlineMs = 2000;

const { sender, receiver } = createSyntheticPair({
  originalDelayMs: 120,
  translatedDelayMs: 800,
  failEvery: 10, // -> failures
  dropTranslationEvery: 7, // -> translation timeouts
});

const results = await runBenchmark({
  sender,
  receiver,
  clock,
  attempts,
  deadlineMs,
  messageFactory: (i) => ({ text: `syn-${i}`, traceId: `t-${i}` }),
});

const c = collect(results);
const line = (label, set) =>
  `${label}: ${JSON.stringify(
    summarize(set.ok, { attempted: c.attempted, failures: set.failures, timeouts: set.timeouts })
  )}`;

console.log("STATUS: SYNTHETIC HARNESS VALIDATION (driver self-test) - NOT application latency");
console.log(line("original  ", c.original));
console.log(line("translated", c.translated));
console.log(
  `driver invariants: attempted=${c.attempted} classified: original=` +
    `${c.original.ok.length}+${c.original.failures}+${c.original.timeouts} translated=` +
    `${c.translated.ok.length}+${c.translated.failures}+${c.translated.timeouts}`
);
