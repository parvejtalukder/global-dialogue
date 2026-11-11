// Centralized language-mapping tests (pure). SIMULATED.
import { toSpeechLocale, isSpeechLanguageSupported } from "../../src/lib/speech/languages.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

ok("bn -> bn-BD", toSpeechLocale("bn") === "bn-BD");
ok("en -> en-US", toSpeechLocale("en") === "en-US");
ok("uppercase EN -> en-US", toSpeechLocale("EN") === "en-US");
ok("padded ' bn ' -> bn-BD", toSpeechLocale(" bn ") === "bn-BD");
ok("a real language maps to a browser locale (ar -> ar-SA)", toSpeechLocale("ar") === "ar-SA");
ok("missing -> null", toSpeechLocale(undefined) === null && toSpeechLocale(null) === null);
ok("isSpeechLanguageSupported('bn') -> true", isSpeechLanguageSupported("bn") === true);
ok("isSpeechLanguageSupported follows the same rule", isSpeechLanguageSupported("ar") === true && isSpeechLanguageSupported("!!") === false);
ok("a plausible but unlisted tag passes through so the engine can report language-not-supported (never English)", toSpeechLocale("xx") === "xx");
ok("garbage input maps to null so the UI asks for a profile language", toSpeechLocale("!!") === null);

console.log(out.join("\n"));
console.log(`SUMMARY languages: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
