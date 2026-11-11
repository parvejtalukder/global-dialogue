// Shared translation path + index preflight (MOCKED; no services).
import { mk, ok, report } from "./harness.mjs";
import { makeTranslationRunner } from "../../src/lib/server/translationPath.js";
import { verifyIndexes, GROUP_INDEX_PLAN } from "../../src/lib/server/indexPlan.js";

const mkRedis = () => {
  const kv = new Map();
  return {
    _store: kv,
    async incr(k) {
      const v = (Number(kv.get(k)) || 0) + 1;
      kv.set(k, String(v));
      return v;
    },
    async pexpire() {
      return 1;
    },
    async get(k) {
      return kv.has(k) ? kv.get(k) : null;
    },
    async set(k, v) {
      kv.set(k, String(v));
      return "OK";
    },
  };
};

const main = async () => {
  // 1. Direct mode calls the configured translateText.
  process.env.TRANSLATION_QUEUE = "0";
  let directCalls = 0;
  const directText = async () => {
    directCalls += 1;
    return "D";
  };
  const directRunner = makeTranslationRunner({ translateText: directText, getRedis: async () => null });
  ok("direct mode uses translateText", (await directRunner("x", "en", "bn", { mode: "final" })) === "D" && directCalls === 1);

  // 2. Queue-enabled mode passes through the SHARED global provider gate.
  const redis = mkRedis();
  process.env.TRANSLATION_QUEUE = "1";
  process.env.REDIS_URL = "redis://mock";
  process.env.QUEUE_RATE_MAX = "1";
  process.env.QUEUE_RATE_DURATION_MS = "60000";
  let gateCalls = 0;
  const gateText = async () => {
    gateCalls += 1;
    return "Q";
  };
  const gateRunner = makeTranslationRunner({ translateText: gateText, getRedis: async () => redis });
  ok("queue mode still translates within the limit", (await gateRunner("x", "en", "bn")) === "Q" && gateCalls === 1);
  let limited = false;
  try {
    await gateRunner("y", "en", "bn");
  } catch (error) {
    limited = error.code === "provider_rate_limit";
  }
  ok("queue mode is throttled by the SAME global limit", limited && gateCalls === 1);

  // 3. An active provider pause blocks direct callers too.
  const pausedRedis = mkRedis();
  pausedRedis._store.set("gd:provider:pause", String(Date.now() + 60000));
  const pausedRunner = makeTranslationRunner({ translateText: async () => "P", getRedis: async () => pausedRedis });
  let paused = false;
  try {
    await pausedRunner("z", "en", "bn");
  } catch (error) {
    paused = error.code === "provider_paused";
  }
  ok("provider pause is honoured by the shared path", paused);

  // 4. The GROUP service uses the shared runner (never a bare translateText).
  process.env.TRANSLATION_QUEUE = "0";
  const shared = mk({
    runTranslation: async (text, src, tgt) => `SHARED[${tgt}]:${text}`,
  });
  const admin = await shared.asAdmin();
  const A = await shared.mkUser({ language: "en" });
  const Bb = await shared.mkUser({ language: "bn" });
  const g = await shared.svc.createGroup({ actor: admin, name: "T", rules: "R" });
  for (const u of [A, Bb]) {
    await shared.svc.requestJoin({ actor: u, groupId: g._id });
    const reqs = await shared.svc.listJoinRequests({ actor: admin, groupId: g._id });
    const r = reqs.find((x) => x.userId === String(u._id));
    await shared.svc.decideJoinRequest({ actor: admin, groupId: g._id, requestId: r._id, approve: true });
  }
  const fl = await shared.svc.grantFloor({ actor: admin, groupId: g._id, userId: String(A._id) });
  await shared.svc.startRecording({ actor: A, groupId: g._id, turnId: fl.turnId, sessionId: "s" });
  const snap = await shared.svc.snapshot({ actor: A, groupId: g._id, turnId: fl.turnId, sessionId: "s", revision: 1, originalText: "hi" });
  ok(
    "group translation goes through the shared runner",
    snap.turn.translations.bn?.text === "SHARED[bn]:hi" && shared.translateCalls.length === 0
  );

  // 5. Index preflight: missing / non-unique are detected.
  const full = {};
  for (const spec of GROUP_INDEX_PLAN) {
    (full[spec.collection] = full[spec.collection] || []).push({
      key: spec.key,
      unique: Boolean(spec.options.unique),
    });
  }
  const fakeDb = (byCol) => ({
    collection: (n) => ({ listIndexes: () => ({ toArray: async () => byCol[n] || [] }) }),
  });
  ok("preflight passes on a complete index set", (await verifyIndexes(fakeDb(full))).ok === true);

  const partial = JSON.parse(JSON.stringify(full));
  partial.group_members = partial.group_members.filter((ix) => !ix.unique); // drop the unique one
  const missing = await verifyIndexes(fakeDb(partial));
  ok("preflight reports a missing unique index", missing.ok === false && missing.missing.length >= 1);

  const wrong = JSON.parse(JSON.stringify(full));
  wrong.group_hands = wrong.group_hands.map((ix) => ({ ...ix, unique: false }));
  const bad = await verifyIndexes(fakeDb(wrong));
  ok("preflight reports a present-but-non-unique index", bad.ok === false && bad.wrong.length >= 1);

  delete process.env.QUEUE_RATE_MAX;
  delete process.env.QUEUE_RATE_DURATION_MS;
  report("groups.infra (mocked)");
};

main();
