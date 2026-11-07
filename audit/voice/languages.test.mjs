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
ok("unsupported 'ar' -> null", toSpeechLocale("ar") === null);
ok("missing -> null", toSpeechLocale(undefined) === null && toSpeechLocale(null) === null);
ok("isSpeechLanguageSupported('bn') -> true", isSpeechLanguageSupported("bn") === true);
ok("isSpeechLanguageSupported('ar') -> false", isSpeechLanguageSupported("ar") === false);

console.log(out.join("\n"));
console.log(`SUMMARY languages: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
