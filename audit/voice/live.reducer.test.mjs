// Pure client reducer tests (no DOM, no network). SIMULATED.
import { applyLiveMessage, mergeOne, readableTranslation } from "../../src/lib/client/liveReducer.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const mk = (o) => ({
  _id: "m1",
  kind: "live",
  liveState: "live",
  transcriptRevision: 0,
  transcript: { originalText: "" },
  translation: { revision: 0, status: "idle", translatedText: null },
  ...o,
});

// multiple updates -> one bubble
let msgs = [];
msgs = applyLiveMessage(msgs, mk({ transcriptRevision: 1, transcript: { originalText: "a" } }));
msgs = applyLiveMessage(msgs, mk({ transcriptRevision: 2, transcript: { originalText: "ab" } }));
ok("R1 multiple updates -> one bubble", msgs.length === 1 && msgs[0].transcriptRevision === 2);

// out-of-order lower transcript rev must not regress
const merged = mergeOne(
  mk({ transcriptRevision: 2, transcript: { originalText: "ab" }, translation: { revision: 2, status: "done", translatedText: "T:ab" } }),
  mk({ transcriptRevision: 1, transcript: { originalText: "a" }, translation: { revision: 1, status: "done", translatedText: "T:a" } })
);
ok("R2 lower transcriptRevision does not regress transcript", merged.transcript.originalText === "ab");
ok("R3 translation keeps the higher revision", merged.translation.revision === 2);

// final is terminal / sticky
const finalMsg = mk({
  liveState: "final",
  transcriptRevision: 5,
  transcript: { originalText: "full" },
  translation: { revision: 5, forState: "final", status: "done", translatedText: "T:full" },
});
const afterLive = mergeOne(finalMsg, mk({ liveState: "live", transcriptRevision: 9, transcript: { originalText: "newer" } }));
ok("R4 final cannot be overwritten by live", afterLive.liveState === "final" && afterLive.transcriptRevision === 5);
const incomingFinal = mergeOne(mk({ liveState: "live" }), finalMsg);
ok("R5 incoming final wins over live", incomingFinal.liveState === "final");

// readable translation fallback
ok(
  "R6 falls back to transcript while pending",
  readableTranslation(mk({ transcript: { originalText: "src" }, translation: { status: "pending", translatedText: null } })) === "src"
);
ok(
  "R7 uses the done translation",
  readableTranslation(mk({ translation: { status: "done", translatedText: "T" } })) === "T"
);

console.log(out.join("\n"));
console.log(`SUMMARY live.reducer: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
