// Sentence segmentation for PROGRESSIVE live translation (NO network/DOM).
import {
  createSegmenter,
  MAX_SEGMENT_CHARS,
  SEGMENT_PAUSE_MS,
} from "../../src/lib/client/voice/segmentation.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// ---- punctuation-committed sentences (the core requirement) ----
{
  const s = createSegmenter();
  const first = s.pushFinal("Hello there.");
  ok("a punctuated final commits ONE segment immediately", first.length === 1 && first[0].text === "Hello there.");
  ok("segment indices are monotonic from 0", first[0].index === 0);

  const second = s.pushFinal("How are you?");
  ok("a second sentence commits while more speech is still coming", second.length === 1 && second[0].index === 1);
}

// Bengali danda must terminate a segment too.
{
  const s = createSegmenter();
  const done = s.pushFinal("আমি ভালো আছি।");
  ok("a Bengali danda terminates a segment", done.length === 1 && done[0].text === "আমি ভালো আছি।");
}

// ---- unfinished text is NOT committed by punctuation --------
{
  const s = createSegmenter();
  const done = s.pushFinal("I am still speaking");
  ok("unfinished text is NOT emitted on a stable result alone", done.length === 0);
  ok("unfinished text is retained as pending", s.pendingText() === "I am still speaking");
}

// ---- bounded pause commits without inventing an ending -------
{
  const s = createSegmenter();
  s.pushFinal("no punctuation here");
  const flushed = s.flushOnPause();
  ok("a bounded pause commits the pending text", flushed?.text === "no punctuation here");
  ok("the committed text is NOT extended with an invented ending", !/[.!?…]$/.test(flushed.text.replace(/[।]$/, "").slice(-1)));
  ok("nothing is emitted when there is no pending text", s.flushOnPause() === null);
  ok("the pause window is bounded", SEGMENT_PAUSE_MS > 0 && SEGMENT_PAUSE_MS < 5000);
}

// ---- growing text splits at punctuation as it arrives --------
{
  const s = createSegmenter();
  ok("partial sentence yields nothing", s.pushFinal("One").length === 0);
  ok("still incomplete yields nothing", s.pushFinal("two").length === 0);
  const done = s.pushFinal("three.");
  ok("the punctuation completes exactly one segment of the whole sentence", done.length === 1 && done[0].text === "One two three.");
}

// ---- bounded length cut (word boundary, no invented ending) ---
{
  const s = createSegmenter({ maxChars: 20 });
  const long = "alpha beta gamma delta epsilon zeta";
  const done = s.pushFinal(long);
  ok("an over-long run is cut into bounded segments", done.length >= 1);
  ok(
    "each emitted segment respects the bound",
    done.every((d) => d.text.length <= 20 + 1)
  );
  ok("no invented punctuation was added", done.every((d) => !/[.!?]$/.test(d.text)));
  const joined = `${done.map((d) => d.text).join(" ")} ${s.pendingText()}`.trim();
  ok("no recognized words are lost by the cut", joined === long);
}

// ---- stop drains the remainder -------------------------------
{
  const s = createSegmenter();
  s.pushFinal("first sentence.");
  s.pushFinal("trailing words");
  const rest = s.takePending();
  ok("Stop drains the remaining text", rest === "trailing words");
  ok("pending is empty after draining", s.pendingText() === "");
  ok("all committed segments are retained for reconciliation", s.allSegments().length === 1);
}

// ---- repeated phrases are preserved, resets clear state ------
{
  const s = createSegmenter();
  const a = s.pushFinal("yes yes yes.");
  ok("a genuinely repeated phrase is preserved", a[0].text === "yes yes yes.");
  s.reset();
  ok("reset clears indices and segments", s.index === 0 && s.allSegments().length === 0 && s.pendingText() === "");
}

console.log(out.join("\n"));
console.log(`SUMMARY voice.segmentation: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
