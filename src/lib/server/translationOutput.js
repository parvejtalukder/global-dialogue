// TRANSLATION-ONLY OUTPUT CONTRACT (shared by the batch and the streaming path).
//
// WHY THIS EXISTS
// Some provider models answer the REQUEST instead of translating it: they emit their
// reasoning/analysis as the message `content`, or they label that reasoning INSIDE
// `content`. Those payloads used to be accepted verbatim and stored as the translated
// message ("Analyze the Request..." style commentary in a Final bubble), and a long
// reasoning preamble also eats the token budget, so the answer can be cut off at
// `finish_reason: "length"` - which must never be accepted as a translation.
//
// THE CONTRACT (what we ask for, and the ONLY shapes we accept)
//   1. `content` holds the translation ONLY. Provider reasoning fields
//      (reasoning / reasoning_content / thinking / analysis) are NEVER merged into it.
//   2. No preamble, no analysis, no restating the instructions, no quotes, no fences.
//   3. If a model labels its output anyway, ONLY an explicitly labelled `Translation:`
//      section that FOLLOWS an explicitly labelled analysis/reasoning section is
//      accepted (see TRANSLATION_OUTPUT_CONTRACT, which asks for exactly that shape).
//      Arbitrary text is never removed and an unlabelled analysis is never salvaged.
//   4. `finish_reason === "length"` (or an explicit truncation marker) is a FAILURE.
//   5. An unchanged echo of the source text (distinct languages, substantial length) is
//      a FAILURE - that is an untranslated answer, not a translation.
//
// This module is pure: no network, no content logging, no persistence.

export const TRANSLATION_OUTPUT_CODES = {
  empty: "provider_empty",
  truncated: "provider_truncated",
  reasoningLeak: "provider_reasoning_leak",
  invalid: "provider_invalid_output",
};

// Provider-side reasoning channels. Read separately and DISCARDED from the translation.
export const REASONING_FIELDS = [
  "reasoning",
  "reasoning_content",
  "reasoning_details",
  "thinking",
  "analysis",
];

// Appended to both system prompts so the supported shape is REQUESTED, not assumed.
export const TRANSLATION_OUTPUT_CONTRACT =
  "Output contract: return ONLY the translated message text - no preamble, no analysis or reasoning, " +
  "no labels (never write \"Translation:\"), no quotes and no code fences, and never restate these " +
  "instructions. If you must reason first, put that reasoning in a separate section labelled " +
  "\"Analysis:\" and end it with a line \"Translation:\" followed by the translation only.";

const asText = (value) => (typeof value === "string" ? value : "");

// Reasoning is read but never returned as translation text.
export const extractMessageContent = (message) => {
  const msg = message && typeof message === "object" ? message : {};
  const reasoning = REASONING_FIELDS.map((field) => asText(msg[field])).join("");
  return {
    content: asText(msg.content),
    hasReasoning: Boolean(reasoning.trim()),
    reasoningLength: reasoning.trim().length,
  };
};

export const extractDeltaContent = (delta) => {
  const d = delta && typeof delta === "object" ? delta : {};
  const reasoning = REASONING_FIELDS.map((field) => asText(d[field])).join("");
  return {
    content: asText(d.content),
    hasReasoning: Boolean(reasoning.trim()),
    reasoningLength: reasoning.trim().length,
  };
};

// A SECTION HEADER is a label that owns its line ("Analysis:\n"). Requiring the line
// break matters: an ordinary message whose first line reads "Plan: meet at 5" is NOT a
// reasoning section, while a provider's analysis preamble always is.
const sectionHeader = (words) =>
  new RegExp(
    `^[ \\t]*(?:[#>*-]{0,3}[ \\t]*)?(?:\\*\\*)?(?:${words})(?:\\*\\*)?[ \\t]*:[ \\t]*\\n`,
    "i"
  );

const ANALYSIS_HEADER_AT_START = sectionHeader(
  "analysis|reasoning|chain[ -]of[ -]thought|thinking|scratchpad|thoughts|plan"
);

// A translation label the CONTRACT itself defines ("Translation:"). Only this strong form
// may be parsed at the very start of an output, and only because nothing precedes it.
const STRONG_TRANSLATION_LABEL = /^[ \t]*(?:[#>*-]{0,3}[ \t]*)?(?:\*\*)?(?:translation|translated[ \t]+(?:text|message|output))(?:\*\*)?[ \t]*(?::|[-–—])[ \t]*/i;

// Used ONLY inside the recovery path: an explicitly labelled translation section, and the
// start of any following labelled analysis so trailing notes are trimmed.
const TRANSLATION_LABEL = /(?:^|\n)[ \t]*(?:[#>*-]{0,3}[ \t]*)?(?:\*\*)?(?:translation|translated[ \t]+(?:text|message|output)|output|result|final answer)(?:\*\*)?[ \t]*(?::|[-–—])[ \t]*/i;
const ANALYSIS_LABEL = /(?:^|\n)[ \t]*(?:[#>*-]{0,3}[ \t]*)?(?:\*\*)?(?:analysis|reasoning|thinking|scratchpad|notes|plan)(?:\*\*)?[ \t]*(?::|[-–—])[ \t]*\n/i;

// Unambiguously meta framing at the START of the output: the model narrating the request.
// Deliberately narrow - "my analysis of the request was wrong" (a normal message) does not
// match, while "Analyze the Request:" / "Let me translate ..." does.
const META_LEAD_PATTERNS = [
  "analyz(?:e|ing)[ \\t]+the[ \\t]+(?:request|message|transcript|text|input|user)",
  "analysis[ \\t]+of[ \\t]+the[ \\t]+(?:request|message|transcript|text|input)",
  "let[ \\t]+me[ \\t]+(?:analyz|translat|break|parse|examine)",
  "i(?:'ll| will| should| need[ \\t]+to| am[ \\t]+going[ \\t]+to)[ \\t]+(?:analyz|translat|break|parse)",
  "we[ \\t]+(?:need[ \\t]+to|should|must)[ \\t]+(?:analyz|translat|break)",
  // "the user asks <someone> to translate" - the task object keeps ordinary sentences such
  // as "the user asks many questions" out of this rule.
  "the[ \\t]+user(?:'s)?[ \\t]+(?:asks|asked|wants|wanted|requests|requested|intends|is[ \\t]+asking)[ \\t]+(?:(?:me|us|you|them|the[ \\t]+assistant|an?[ \\t]+\\w+)[ \\t]+)?(?:to[ \\t]+)?(?:translat|convert|render|output|turn)",
  "user[ \\t]+request[ \\t]*:",
  "as[ \\t]+an?[ \\t]+(?:ai|assistant|translation[ \\t]+engine|language[ \\t]+model)",
  "here(?:'s| is)[ \\t]+(?:the|my)[ \\t]+(?:translation|analysis|reasoning|thought)",
  "translat(?:ed|ion)[ \\t]+(?:of|into)[ \\t]+",
  "(?:source|target)[ \\t]+language[ \\t]*:",
  "(?:message|transcript|input|request)[ \\t]*:",
  "instructions?[ \\t]*:",
  "i[ \\t]+cannot[ \\t]+(?:translate|assist|help)",
];
const META_LEAD = new RegExp(
  "^[ \\t]*(?:[#>*-]{0,3}[ \\t]*)?(?:\\*\\*)?(?:" + META_LEAD_PATTERNS.join("|") + ")",
  "i"
);

const TRUNCATION_MARKER =
  /\[(?:truncated|cut[ -]?off|incomplete|unfinished|continued)\]|\u2026\s*$|\bthe[ \t]+translation[ \t]+is[ \t]+incomplete\b/i;

const normalize = (value) => asText(value).replace(/\r\n?/g, "\n").trim();

const unwrapSingleFence = (text) => {
  const match = text.match(/^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/);
  return match && match[1].trim() ? match[1].trim() : null;
};

// ONLY content that the model explicitly LABELLED may be dropped - an analysis section it
// was asked to label, or the contract's own "Translation:" label. Nothing before a strong
// label is ever discarded (there is nothing before it).
const recoverLabelledTranslation = (text) => {
  const strong = STRONG_TRANSLATION_LABEL.exec(text);
  if (strong) {
    const body = text.slice(strong[0].length).trim();
    return body || null;
  }
  const translation = TRANSLATION_LABEL.exec(text);
  if (!translation) return null;
  const head = text.slice(0, translation.index);
  // Recover ONLY from an explicitly labelled analysis/meta section that PRECEDES it, so a
  // plain message that merely contains "Result:" later is never rewritten.
  if (!ANALYSIS_HEADER_AT_START.test(head) && !META_LEAD.test(head)) return null;
  let body = text.slice(translation.index + translation[0].length);
  const next = ANALYSIS_LABEL.exec(body); // a trailing "Notes:"-style analysis section
  if (next) body = body.slice(0, next.index);
  body = body.trim();
  return body || null;
};

// Validate one provider output against the contract.
// -> { ok: true, text, recovered } | { ok: false, code }
export const validateTranslationOutput = (
  text,
  { sourceText = "", finishReason = null, hasReasoning = false, source = "", target = "" } = {}
) => {
  const fail = (code) => ({ ok: false, code });
  let out = normalize(text);

  // A cut-off answer is a failure even when the text we have looks plausible.
  if (finishReason === "length") return fail(TRANSLATION_OUTPUT_CODES.truncated);
  if (!out) return fail(TRANSLATION_OUTPUT_CODES.empty);
  if (TRUNCATION_MARKER.test(out)) return fail(TRANSLATION_OUTPUT_CODES.truncated);

  const unfenced = unwrapSingleFence(out);
  if (unfenced) out = unfenced;

  // 1. Contract-labelled or analysis-preceded output -> recover ONLY the labelled part.
  const recovered = recoverLabelledTranslation(out);
  if (recovered) {
    if (TRUNCATION_MARKER.test(recovered)) return fail(TRANSLATION_OUTPUT_CODES.truncated);
    return { ok: true, text: recovered, recovered: true };
  }
  // A strong label with nothing after it is malformed, not a translation.
  if (STRONG_TRANSLATION_LABEL.test(out)) return fail(TRANSLATION_OUTPUT_CODES.invalid);

  // 2. Commentary that would reach the reader as "the translation" is never acceptable, and
  //    it is never blindly stripped - the analysis IS the failure.
  if (ANALYSIS_HEADER_AT_START.test(out) || META_LEAD.test(out)) {
    return fail(TRANSLATION_OUTPUT_CODES.reasoningLeak);
  }

  // Untranslated echo: the same text back, distinct languages, substantial length. Short
  // strings ("OK", names, numbers) are exempt because a translation may legitimately equal them.
  const sourceTextNormalized = normalize(sourceText);
  const distinctLanguages =
    sourceTextNormalized.length > 0 &&
    Boolean(source) &&
    Boolean(target) &&
    String(target).trim().toLowerCase() !== String(source).trim().toLowerCase();
  if (
    distinctLanguages &&
    sourceTextNormalized.length >= 24 &&
    out.length >= 24 &&
    out.toLowerCase() === sourceTextNormalized.toLowerCase()
  ) {
    return fail(TRANSLATION_OUTPUT_CODES.invalid);
  }

  if (hasReasoning && out.length < 2) return fail(TRANSLATION_OUTPUT_CODES.invalid);

  return { ok: true, text: out, recovered: false };
};

// Safe, user-facing message per code (never contains provider text).
export const outputErrorMessage = (code) =>
  code === TRANSLATION_OUTPUT_CODES.truncated
    ? "Translation output was truncated."
    : code === TRANSLATION_OUTPUT_CODES.reasoningLeak
    ? "Translation provider returned commentary instead of a translation."
    : code === TRANSLATION_OUTPUT_CODES.empty
    ? "Translation provider returned empty text."
    : "Translation provider returned an unusable translation.";
