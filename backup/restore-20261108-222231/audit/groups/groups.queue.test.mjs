// Group translation QUEUE wiring (MOCKED): proves the durable intent model, the
// worker-core GROUP_TURN processor, atomic claim/commit guards, per-language
// isolation, and stale/duplicate handling. These are LOGIC/CONTRACT tests — they
// do NOT exercise real Redis/Mongo/BullMQ or a translation provider.
import { ObjectId } from "mongodb";
import { createMockDB } from "../voice/mockdb.mjs";
import { createIntent, dedupeKeyFor, JOB_KIND, INTENT } from "../../src/lib/queue/intents.js";
import { processGroupIntent } from "../../src/lib/queue/worker-core.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const mkDeps = (over = {}) => {
  const state = { commits: [], fails: [], superseded: false, done: 0 };
  const turn =
    over.turn === undefined
      ? {
          _id: new ObjectId(),
          groupId: new ObjectId(),
          turnId: 1,
          state: "recording",
          speakerLanguage: "en",
          transcript: { originalText: "hello world", transcriptRevision: 2 },
          translations: {},
        }
      : over.turn;
  const intent = {
    _id: over.intentId ?? "i1",
    kind: JOB_KIND.GROUP_TURN,
    status: INTENT.PENDING,
    groupId: String((turn && turn.groupId) || "g1"),
    turnId: 1,
    language: "bn",
    revision: 2,
    mode: "live",
    attempt: 1,
    ...(over.intent || {}),
  };
  const deps = {
    loadIntent: async () => intent,
    loadGroupTurn: async () => (over.turnMissing ? null : turn),
    claimGroupTranslation: async () => over.claimOpen !== false,
    translateText: async (text, src, tgt) => {
      if (over.throwFor && over.throwFor === tgt) {
        const error = new Error("provider boom");
        error.code = over.throwCode || "provider_http";
        error.status = over.throwStatus ?? 500;
        throw error;
      }
      return `T[${tgt}:${intent.mode}]:${text}`;
    },
    applyGroupTranslation: async (args) => {
      state.commits.push(args);
    },
    markDone: async () => {
      state.done += 1;
      intent.status = INTENT.DONE;
    },
    markFailed: async (id, code) => {
      state.fails.push(code);
      intent.status = INTENT.FAILED;
    },
    markSuperseded: async () => {
      state.superseded = true;
      intent.status = INTENT.SUPERSEDED;
    },
    now: () => new Date(),
  };
  return { deps, state, intent, turn };
};

const main = async () => {
  // --- intent model: dedupe key + idempotent create -------------------------
  ok(
    "group dedupe key encodes group/turn/language/revision/mode/attempt",
    dedupeKeyFor({
      kind: JOB_KIND.GROUP_TURN,
      groupId: "g1",
      turnId: 7,
      language: "bn",
      revision: 3,
      mode: "final",
      attempt: 2,
    }) === "gt:g1:7:bn:3:final:2"
  );

  const db = createMockDB();
  const a = await createIntent(db, {
    kind: JOB_KIND.GROUP_TURN,
    groupId: "g1",
    turnId: 1,
    language: "bn",
    revision: 2,
    mode: "live",
    attempt: 1,
  });
  const b = await createIntent(db, {
    kind: JOB_KIND.GROUP_TURN,
    groupId: "g1",
    turnId: 1,
    language: "bn",
    revision: 2,
    mode: "live",
    attempt: 1,
  });
  ok("identical group intent is deduplicated (same record)", String(a._id) === String(b._id));
  ok("persisted intent carries group fields", a.groupId === "g1" && a.turnId === 1 && a.language === "bn" && a.mode === "live");

  const c = await createIntent(db, {
    kind: JOB_KIND.GROUP_TURN,
    groupId: "g1",
    turnId: 1,
    language: "bn",
    revision: 2,
    mode: "live",
    attempt: 2,
  });
  ok("an explicit retry (new attempt) creates a distinct intent", String(c._id) !== String(a._id));

  // --- worker-core GROUP_TURN: happy path -----------------------------------
  {
    const { deps, state } = mkDeps();
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("live job while recording succeeds", res.outcome === "done");
    ok("commit wrote translated text", state.commits.length === 1 && state.commits[0].translatedText === "T[bn:live]:hello world");
    ok("commit marked done", state.commits[0].status === "done");
  }

  // --- final content is allowed AFTER the turn ends -------------------------
  {
    const { deps, state } = mkDeps({
      turn: {
        groupId: new ObjectId(),
        turnId: 1,
        state: "final",
        speakerLanguage: "en",
        transcript: { originalText: "finalized text", transcriptRevision: 4 },
        translations: {},
      },
      intent: { mode: "final", revision: 4 },
    });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("final translation of accepted content succeeds after the turn ended", res.outcome === "done");
    ok("final commit stored", state.commits[0].status === "done");
  }

  // --- stale LIVE content after the turn ended is superseded ----------------
  {
    const { deps, state } = mkDeps({
      turn: {
        groupId: new ObjectId(),
        turnId: 1,
        state: "final",
        speakerLanguage: "en",
        transcript: { originalText: "x", transcriptRevision: 2 },
        translations: {},
      },
    });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("live job after the turn ended is superseded", res.outcome === "superseded_not_recording");
    ok("no commit happened for a superseded live job", state.commits.length === 0 && state.superseded === true);
  }

  // --- stale revision (live) cannot translate newer accepted text -----------
  {
    const { deps, state } = mkDeps({
      turn: {
        groupId: new ObjectId(),
        turnId: 1,
        state: "recording",
        speakerLanguage: "en",
        transcript: { originalText: "newer", transcriptRevision: 5 },
        translations: {},
      },
      intent: { revision: 2 },
    });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("stale live revision is superseded", res.outcome === "superseded_stale");
    ok("stale live job did not commit", state.commits.length === 0);
  }

  // --- duplicate delivery: claim already owned ------------------------------
  {
    const { deps, state } = mkDeps({ claimOpen: false });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("a duplicate delivery is deduped (claim already owned)", res.outcome === "deduped");
    ok("deduped delivery performs no second translation/commit", state.commits.length === 0);
  }

  // --- revoked turn / missing content ---------------------------------------
  {
    const { deps, state } = mkDeps({ turnMissing: true });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("a missing (revoked) turn is rejected", res.outcome === "turn_missing");
    ok("missing turn marks the intent failed", state.fails[0] === "turn_missing");
  }

  // --- no-op language (source === target) -----------------------------------
  {
    const { deps, state } = mkDeps({ intent: { language: "en" } });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("source===target is a no-op (no provider call)", res.outcome === "noop_language" && state.commits.length === 0);
  }

  // --- per-language failure isolation ---------------------------------------
  {
    const { deps, state } = mkDeps({ throwFor: "bn", throwCode: "provider_http", throwStatus: 400 });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("a terminal provider error fails ONLY this language", res.outcome === "failed" && res.code === "provider_http");
    ok("failed commit does not write text (prior readable text preserved)", state.commits[0].translatedText === null && state.commits[0].status === "failed");
    ok("failed intent recorded", state.fails[0] === "provider_http");
  }

  // --- transient/deferral errors bubble up to the worker (never settle) ------
  {
    const { deps, state } = mkDeps({ throwFor: "bn", throwCode: "defer_local" });
    let threw = false;
    try {
      await processGroupIntent({ intentId: "i1", deps });
    } catch {
      threw = true;
    }
    ok("local deferrals rethrow so the worker defers (no settle)", threw === true && state.commits.length === 0);
  }
  {
    const { deps } = mkDeps({ throwFor: "bn", throwCode: "provider_rate_limit" });
    let threw = false;
    try {
      await processGroupIntent({ intentId: "i1", deps });
    } catch {
      threw = true;
    }
    ok("transient provider errors rethrow for a bounded retry", threw === true);
  }

  // --- already-settled intents are skipped ----------------------------------
  {
    const { deps, state } = mkDeps({ intent: { status: INTENT.DONE } });
    const res = await processGroupIntent({ intentId: "i1", deps });
    ok("an already-settled intent is not reprocessed", res.outcome === "already_settled" && state.commits.length === 0);
  }

  // --- storage-level claim/commit guards (real mock db) ---------------------
  {
    const sdb = createMockDB();
    const turns = sdb.collection("group_turns");
    const gid = new ObjectId();
    await turns.insertOne({ groupId: gid, turnId: 1, translations: {} });
    const key = "2:live:1";
    const first = await turns.findOneAndUpdate(
      { groupId: gid, turnId: 1, "translations.bn.pendingKey": { $ne: key } },
      { $set: { "translations.bn.pendingKey": key, "translations.bn.status": "pending" } },
      { returnDocument: "after" }
    );
    const dup = await turns.findOneAndUpdate(
      { groupId: gid, turnId: 1, "translations.bn.pendingKey": { $ne: key } },
      { $set: { "translations.bn.status": "pending" } },
      { returnDocument: "after" }
    );
    ok("atomic claim: first delivery wins, duplicate is blocked", Boolean(first) && dup === null);

    await turns.findOneAndUpdate(
      { groupId: gid, turnId: 1, "translations.bn.pendingKey": key },
      { $set: { "translations.bn.text": "translated", "translations.bn.status": "done" } },
      { returnDocument: "after" }
    );
    const afterCommit = await turns.findOne({ groupId: gid, turnId: 1 });
    ok("guarded commit stored the translated text", afterCommit.translations.bn.text === "translated");

    await turns.findOneAndUpdate(
      { groupId: gid, turnId: 1, "translations.bn.pendingKey": key },
      { $set: { "translations.bn.status": "failed", "translations.bn.errorCode": "x" } },
      { returnDocument: "after" }
    );
    const afterFail = await turns.findOne({ groupId: gid, turnId: 1 });
    ok("failure path preserves the previously readable text", afterFail.translations.bn.text === "translated");

    const stale = await turns.findOneAndUpdate(
      { groupId: gid, turnId: 1, "translations.bn.pendingKey": "1:live:9" },
      { $set: { "translations.bn.text": "STALE" } },
      { returnDocument: "after" }
    );
    ok("a stale/foreign claim key cannot overwrite newer content", stale === null);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY groups.queue (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

