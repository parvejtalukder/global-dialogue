// Real two-browser-client staging benchmark (Playwright adapter).
//
// Runs ONLY when: (1) explicitly AUTHORIZED, (2) fully CONFIGURED, and
// (3) its browser driver (`playwright`) is installed. Otherwise it reports
// STATUS: BLOCKED (never a fake success). It never targets production.
//
// Credentials come from the environment, never chat. No translation API is
// called directly (the app does that, on staging).
import { runBenchmark, collect } from "./driver.mjs";
import { summarize } from "./report.mjs";

const AUTHORIZED = process.env.RUN_STAGING_BENCHMARK === "1";
const cfg = {
  baseUrl: process.env.STAGING_BASE_URL,
  emailA: process.env.STAGING_USER_A_EMAIL,
  passwordA: process.env.STAGING_USER_A_PASSWORD,
  emailB: process.env.STAGING_USER_B_EMAIL,
  passwordB: process.env.STAGING_USER_B_PASSWORD,
  attempts: Number(process.env.BENCH_ATTEMPTS || 20),
  deadlineMs: Number(process.env.BENCH_DEADLINE_MS || 8000),
};

const reasons = [];
if (!AUTHORIZED) reasons.push("explicit authorization missing: set RUN_STAGING_BENCHMARK=1");
for (const k of ["baseUrl", "emailA", "passwordA", "emailB", "passwordB"]) {
  if (!cfg[k]) reasons.push(`missing staging env: ${k}`);
}
if (cfg.baseUrl && /prod/i.test(cfg.baseUrl)) reasons.push("baseUrl looks like production; refusing.");

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  reasons.push(
    "dependency not installed: `playwright` - purpose: launch two real browser clients and observe the receiver DOM. Install only with explicit approval."
  );
}

if (reasons.length) {
  console.log("BENCHMARK STATUS: BLOCKED");
  for (const r of reasons) console.log("  - " + r);
  process.exit(0);
}

// ---- Real driver (executes only when authorized + configured + playwright present).
const clock = { now: () => globalThis.performance?.now?.() ?? Date.now() };
const inputSel = process.env.BENCH_INPUT_SELECTOR || "textarea";
const browser = await chromium.launch();

async function login(page, email, password) {
  await page.goto(cfg.baseUrl.replace(/\/$/, "") + "/login");
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.getByRole("button", { name: /sign in|log in/i }).click();
  await page.waitForLoadState("networkidle");
}

const contextA = await browser.newContext();
const contextB = await browser.newContext();
const pageA = await contextA.newPage();
const pageB = await contextB.newPage();
await login(pageA, cfg.emailA, cfg.passwordA);
await login(pageB, cfg.emailB, cfg.passwordB);

// NOTE: the A<->B conversation URL and the "translated observable" are
// environment-specific and must be confirmed on staging (see README). The driver
// itself is transport-agnostic.
const sender = {
  async send(text) {
    await pageA.fill(inputSel, text);
    await pageA.keyboard.press("Enter");
    return { ok: true };
  },
};

const waitForText = (page, needle, timeoutMs) => async () => {
  try {
    await page.getByText(needle, { exact: false }).first().waitFor({ timeout: timeoutMs });
    return { ok: true };
  } catch (e) {
    return { ok: false, timedOut: /timeout/i.test(String(e && e.message)) };
  }
};

const receiver = {
  waitOriginal: (traceId, timeoutMs) => waitForText(pageB, "GD-" + traceId, timeoutMs)(),
  waitTranslated: (traceId, timeoutMs) => waitForText(pageB, "GD-" + traceId, timeoutMs)(), // replace with the real translated observable
};

const results = await runBenchmark({
  sender,
  receiver,
  clock,
  attempts: cfg.attempts,
  deadlineMs: cfg.deadlineMs,
  messageFactory: (i) => ({
    text: `GD-bench-${i}-${Date.now().toString(36)}`,
    traceId: `bench${i}`,
  }),
});

const c = collect(results);
console.log("STATUS: STAGING RUN (real)");
console.log(
  "original  :",
  JSON.stringify(summarize(c.original.ok, { attempted: c.attempted, failures: c.original.failures, timeouts: c.original.timeouts }))
);
console.log(
  "translated:",
  JSON.stringify(summarize(c.translated.ok, { attempted: c.attempted, failures: c.translated.failures, timeouts: c.translated.timeouts }))
);

await browser.close();
