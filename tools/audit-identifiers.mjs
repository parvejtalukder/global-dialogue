// Identifier audit for the reconstructed hook: every helper/API name the file uses must be
// either IMPORTED or DECLARED in the file itself. Missing bindings are the "ReferenceError"
// class of bug that string-based tests do not catch.
import { readFileSync } from "node:fs";

const file = process.argv[2] || "src/hooks/useLiveVoice.js";
const src = readFileSync(file, "utf8");

const imported = new Set();
for (const m of src.matchAll(/import\s+([\s\S]*?)\s+from\s+"[^"]+";/g)) {
  const clause = m[1];
  const named = clause.match(/\{([\s\S]*?)\}/);
  if (named) {
    for (const part of named[1].split(",")) {
      const name = part.split(" as ").pop().trim();
      if (name) imported.add(name);
    }
  }
  const def = clause.replace(/\{[\s\S]*?\}/, "").replace(/,/g, " ").trim();
  if (def && !def.startsWith("{")) imported.add(def.split(/\s+/)[0]);
}

const declared = new Set();
for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of src.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
// parameters + destructured bindings + catch params (covers `s`, `info`, `error`, ...)
for (const m of src.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
  for (const part of m[1].split(",")) {
    const name = part.replace(/[{}\s]|=[\s\S]*$/g, "").split(":").pop();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name);
  }
}
for (const m of src.matchAll(/\{\s*([^}]*)\s*\}\s*=/g)) {
  for (const part of m[1].split(",")) {
    const name = part.split(":").pop().replace(/=.+$/, "").trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name);
  }
}

// Destructured bindings ANYWHERE (function parameters, options objects, assignments), so a
// service factory's injected dependencies (`getDB`, `translateText`, ...) are not reported
// as unresolved identifiers.
for (const m of src.matchAll(/\{\s*([^{}]*?)\s*\}\s*(?:=>|=|\)|,)/g)) {
  for (const part of m[1].split(",")) {
    const name = part
      .split(":")
      .pop()
      .replace(/=[\s\S]*$/, "")
      .replace(/[^\w$]/g, "");
    if (/^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name);
  }
}

const GLOBALS = ["window", "document", "navigator", "console", "globalThis", "process", "crypto", "Date", "Math", "JSON", "Object", "Array", "Promise", "Set", "Map", "Boolean", "Number", "String", "Error", "RegExp", "queueMicrotask", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "fetch", "AbortController", "URL", "URLSearchParams", "undefined", "null", "true", "false", "this", "super", "arguments", "encodeURIComponent", "decodeURIComponent"];

// Language keywords that the call scanner sees as `name(` but are not identifiers.
const KEYWORDS = ["async", "await", "for", "if", "while", "return", "catch", "switch", "typeof", "new", "do", "else", "try", "finally", "import", "export", "function", "class", "delete", "void", "yield", "in", "of", "with"];

// Strip comments/strings first so prose cannot masquerade as code, and capture
// array-destructuring setters (`const [x, setX] = useState(...)`).
const code = src
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/^\s*\/\/.*$/gm, " ")
  .replace(/(^|[^:])\/\/.*$/gm, "$1 ")
  .replace(/`[^`]*`/g, '""')
  .replace(/"[^"\n]*"/g, '""')
  .replace(/'[^'\n]*'/g, '""');

const localBindings = new Set();
for (const m of code.matchAll(/const\s*\[\s*([^\]]+)\s*\]/g)) {
  for (const part of m[1].split(",")) {
    const name = part.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) localBindings.add(name);
  }
}

const called = new Set();
for (const m of code.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) called.add(m[1]);

// Bindings whose absence is a crash (not a style issue). Extra names may be passed on the
// command line: `node tools/audit-identifiers.mjs <file> name1,name2`.
const DEFAULT_WATCH = [
  "detectSpeechRecognition",
  "classifySpeechError",
  "canStart",
  "isCurrentSession",
  "toSpeechLocale",
  "recordVoiceEvent",
  "createLivePipeline",
  "resolveConfirmationDeadline",
  "isAuthoritativeTerminal",
  "validateTranslationOutput",
  "logTranslationOutcome",
  "startTrace",
];
const watch = [...DEFAULT_WATCH, ...(process.argv[3] ? process.argv[3].split(",") : [])];

const report = [];
for (const name of new Set([...watch, ...called])) {
  if (imported.has(name) || declared.has(name) || localBindings.has(name)) continue;
  if (GLOBALS.includes(name) || KEYWORDS.includes(name)) continue;
  // PascalCase/ALL-CAPS identifiers are JSX components, types and constants, not the
  // free-function calls this audit is about.
  if (/^[A-Z]/.test(name)) continue;
  // Only identifiers the file actually USES can be missing bindings.
  if (!called.has(name)) continue;
  report.push(name);
}

console.log(`file: ${file}`);
console.log(`imported: ${[...imported].sort().join(", ")}`);
console.log("WATCH STATUS:");
let missingWatch = 0;
for (const name of new Set(watch)) {
  // "unused" is normal: a file only needs the bindings it actually calls.
  const status = imported.has(name)
    ? "imported"
    : declared.has(name)
    ? "declared"
    : localBindings.has(name)
    ? "local"
    : GLOBALS.includes(name)
    ? "global"
    : called.has(name)
    ? "MISSING"
    : "unused here";
  if (status === "MISSING") {
    missingWatch += 1;
    console.log(`  MISSING ${name}`);
  }
}
console.log(
  `UNRESOLVED CALLS/IDENTIFIERS: ${report.length ? report.sort().join(", ") : "none"}`
);
process.exitCode = report.length || missingWatch ? 1 : 0;
