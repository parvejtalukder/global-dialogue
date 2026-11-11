// Sentence-by-sentence progressive reducer (NO DOM/network).
import {
  applyLiveMessage,
  mergeOne,
  mergeSegments,
  progressiveSegments,
  readableTranslation,
} from "../../src/lib/client/liveReducer.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const base = (o = {}) => ({
  _id: "m1",
  kind: "live",
  liveState: "live",
  transcriptRevision: 1,
  transcript: { originalText: "আমি ভালো আছি।" },
  translation: { revision: 0, status: "idle", translatedText: null },
  segments: [],
  serverVersion: 0,
  ...o,
});

const main = async () => {
  // ---- progressive: sentence 1 shows while the session is still LIVE --------
  {
    const seg0 = { index: 0, revision: 1, originalText: "আমি ভালো আছি।", translatedText: "I am fine.", status: "done" };
    const msg = mergeOne(base(), base({ segments: [seg0], serverVersion: 1 }));
    ok("a live bubble exposes its translated segment", progressiveSegments(msg).length === 1);
    ok("the receiver reads sentence 1 before any final exists", readableTranslation(msg) === "I am fine.");
  }

  // ---- segments accumulate in ORDER inside ONE bubble ----------------------
  {
    let msgs = applyLiveMessage([], base());
    msgs = applyLiveMessage(msgs, base({ segments: [{ index: 0, revision: 1, translatedText: "One.", status: "done" }] }));
    msgs = applyLiveMessage(
      msgs,
      base({
        transcriptRevision: 2,
        segments: [
          { index: 0, revision: 1, translatedText: "One.", status: "done" },
          { index: 1, revision: 2, translatedText: "Two.", status: "done" },
        ],
      })
    );
    ok("ONE session stays ONE bubble", msgs.length === 1);
    ok("progressive text is ordered", readableTranslation(msgs[0]) === "One. Two.");
    ok("out-of-order arrival is sorted by index", mergeSegments([{ index: 1, revision: 1, translatedText: "Two." }], [{ index: 0, revision: 1, translatedText: "One." }]).map((s) => s.index).join(",") === "0,1");
  }

  // ---- a segment result can never overwrite FINAL -------------------------
  {
    const seg = { index: 0, revision: 1, translatedText: "old segment", status: "done" };
    const finalMsg = base({
      liveState: "final",
      translation: { revision: 5, status: "done", translatedText: "RECONCILED FINAL" },
      segments: [seg],
    });
    const merged = mergeOne(finalMsg, base({ segments: [seg] }));
    ok("Final is terminal (unchanged by later events)", merged.liveState === "final");
    ok("the reconciled final translation wins over segments", readableTranslation(merged) === "RECONCILED FINAL");
    ok("segments carried by the final payload are retained for display", progressiveSegments(merged).length === 1);

    // A LATE segment update arriving after final must not change anything.
    const late = mergeOne(merged, base({ liveState: "live", segments: [{ index: 0, revision: 9, translatedText: "LATE", status: "done" }] }));
    ok("a late segment after Final cannot overwrite the bubble", readableTranslation(late) === "RECONCILED FINAL" && late.liveState === "final");
  }

  // ---- repeated sentences are preserved (distinct indices) ----------------
  {
    const rep = mergeSegments([], [
      { index: 0, revision: 1, translatedText: "yes", status: "done" },
      { index: 1, revision: 2, translatedText: "yes", status: "done" },
    ]);
    ok("a legitimately repeated sentence is kept twice", rep.length === 2 && rep[1].translatedText === "yes");
  }

  // ---- same index: only the newer revision advances -----------------------
  {
    const merged = mergeSegments(
      [{ index: 0, revision: 1, translatedText: "hello wor", status: "done" }],
      [{ index: 0, revision: 2, translatedText: "hello world.", status: "done" }]
    );
    ok("a newer revision replaces the same segment", merged.length === 1 && merged[0].translatedText === "hello world.");
    const stale = mergeSegments(
      [{ index: 0, revision: 2, translatedText: "hello world.", status: "done" }],
      [{ index: 0, revision: 1, translatedText: "hello wor", status: "done" }]
    );
    ok("an older revision never regresses a segment", stale[0].translatedText === "hello world.");
  }

  // ---- no segments -> honest fallback (old records unchanged) -------------
  {
    const legacy = base({ segments: undefined });
    ok("a legacy record falls back to the source transcript", readableTranslation(legacy) === "আমি ভালো আছি।");
  }

  // ---- a failed segment never becomes 'Listening…' text -------------------
  {
    const failed = base({ segments: [{ index: 0, revision: 1, translatedText: null, status: "failed", errorCode: "provider_error" }] });
    ok("a failed segment contributes no text", progressiveSegments(failed).length === 0);
    ok("the bubble falls back to the transcript instead of blank/fake text", readableTranslation(failed) === "আমি ভালো আছি।");
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY voice.segments.reducer: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
