// Phase 0 audit harness — isolated, offline, in-memory only.
//
// EXECUTION SOURCE (which tests run REAL extracted code vs a MIRROR):
//   - T1, T2, T2b execute the ACTUAL uniqueMessages / mergeMessages extracted
//     verbatim from src/hooks/useChat.js (they are module-private, so extraction
//     is the only way to run them without editing source).
//   - T3, T4 MIRROR the effect-level reducers (handleMessageTranslated and the
//     conversation-preview patch) because those live inside React effects and
//     are not exported. The mirror is a stated limitation.
//
// These are BUG-REPRODUCTION assertions (they assert CURRENT behaviour). Do NOT
// convert them into "fixed" assertions until the implementation is corrected
// and re-tested.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const src = readFileSync(resolve(repo, "src/hooks/useChat.js"), "utf8");
const start = src.indexOf("const uniqueMessages");
const end = src.indexOf("const useChat =");
if (start < 0 || end < 0) throw new Error("Could not locate helpers in useChat.js");
const { uniqueMessages, mergeMessages } = new Function(
  src.slice(start, end) + "\nreturn { uniqueMessages, mergeMessages };"
)();

let pass = 0;
let fail = 0;
const out = [];
const check = (name, cond) => {
  out.push(`${cond ? "PASS" : "FAIL"} - ${name}`);
  cond ? pass++ : fail++;
};

// --- ACTUAL SOURCE (extracted): useChat.js:10-20 and :23-39 ---
const m = { _id: "1", textMessage: { translationStatus: "pending" } };
let s = uniqueMessages([], m);
s = uniqueMessages(s, m);
check("[actual-source:extracted] T1 uniqueMessages dedupes duplicate delivery", s.length === 1);

const done = { _id: "2", textMessage: { translationStatus: "done", translatedText: "T" } };
const pending = { _id: "2", textMessage: { translationStatus: "pending", translatedText: null } };
check(
  "[actual-source:extracted][BUG] T2 merge([done],[pending]) regresses completed -> pending",
  mergeMessages([done], [pending])[0].textMessage.translationStatus === "pending"
);
check(
  "[actual-source:extracted] T2b merge([pending],[done]) -> done (control)",
  mergeMessages([pending], [done])[0].textMessage.translationStatus === "done"
);

// --- MIRROR (limitation): effect reducers, not exported ---
const handleTranslated = (prev, { _id, translatedText }) =>
  prev.map((x) =>
    String(x._id) !== String(_id)
      ? x
      : { ...x, textMessage: { ...x.textMessage, translatedText, translationStatus: "done" } }
  );
check(
  "[mirror:effect-reducer][BUG] T3 translation event arriving before history is dropped",
  handleTranslated([], { _id: "9", translatedText: "X" }).length === 0
);

let convos = [{ _id: "u1", lastMessageId: "m1", lastMessage: "orig", lastMessageSenderId: "other" }];
convos = convos.map((c) =>
  c.lastMessageId === "m1" && String(c.lastMessageSenderId) !== "me"
    ? { ...c, lastMessage: "TRANSLATED" }
    : c
);
const patched = convos[0].lastMessage;
convos = [{ _id: "u1", lastMessageId: "m1", lastMessage: "orig", lastMessageSenderId: "other" }];
check(
  "[mirror:effect-reducer][BUG] T4 stale conversation fetch overwrites translated preview",
  patched === "TRANSLATED" && convos[0].lastMessage === "orig"
);

console.log(out.join("\n"));
console.log(
  `SUMMARY bug-reproduction checks: N=${pass + fail} pass=${pass} fail=${fail} (unit checks, NOT latency)`
);

process.exit(fail === 0 ? 0 : 1);
