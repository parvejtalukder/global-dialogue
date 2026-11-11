// Reader language for the moderated discussion room (LOCKED to the member's saved
// profile language — there is no in-room selector): the generate-on-demand
// history-language contract against the REAL service (MOCKED db/provider), the pure
// client helpers the room is built on, and proof that a backfill cannot clobber
// realtime turns or the reconnect cursor.
import { mk, ok, report } from "./harness.mjs";
import { mergeTurns } from "../../src/lib/client/groupReducer.js";
import {
  READER_HISTORY_LIMIT,
  READER_HISTORY_MAX_PAGES,
  hasHistoryToPrepare,
  historyLanguagePath,
  historyLanguageRequest,
  nextHistoryPage,
  normalizeLanguage,
  readerLanguageNotice,
  resolveReaderLanguage,
  shouldRequestHistory,
} from "../../src/lib/client/groupLanguage.js";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

// One complete moderated turn: grant -> explicit start -> snapshot -> finalize.
const speakAndFinalize = async (svc, admin, groupId, speaker, session, text) => {
  const floor = await svc.grantFloor({ actor: admin, groupId, userId: String(speaker._id) });
  await svc.startRecording({ actor: speaker, groupId, turnId: floor.turnId, sessionId: session });
  await svc.snapshot({ actor: speaker, groupId, turnId: floor.turnId, sessionId: session, revision: 1, originalText: text });
  return svc.finalizeTurn({ actor: speaker, groupId, turnId: floor.turnId, sessionId: session, revision: 2, originalText: text });
};

const main = async () => {
  const { svc, translateCalls, mkUser, asAdmin, expectStatus } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "Speaker" });
  const R = await mkUser({ language: "bn", displayName: "Reader" });
  const group = await svc.createGroup({ actor: admin, name: "Moderated room", rules: "R" });
  const gid = group._id;
  await join(svc, admin, gid, A);
  await join(svc, admin, gid, R);

  await speakAndFinalize(svc, admin, gid, A, "s1", "first one");
  await speakAndFinalize(svc, admin, gid, A, "s2", "second one");
  await speakAndFinalize(svc, admin, gid, A, "s3", "third one");

  // --- 1. Opening a room in a new language generates the history on demand ----
  const before = translateCalls.length;
  const gen = await svc.generateHistoryLanguage({ actor: R, groupId: gid, language: " TA ", limit: READER_HISTORY_LIMIT });
  ok("history-language accepts a raw target code and normalizes it", gen.language === "ta");
  ok("every finalized turn is prepared for the new language", gen.generated === 3);
  const calls = translateCalls.slice(before);
  ok(
    "provider work is one call per turn, in final mode, into the requested language",
    calls.length === 3 && calls.every((c) => c.tgt === "ta" && c.mode === "final")
  );

  // --- 2. The transcript the room re-fetches renders in that language ---------
  const historyTa = await svc.listTurns({ actor: R, groupId: gid });
  ok("the transcript exposes the new language on every turn", historyTa.length === 3 && historyTa.every((t) => t.translations.ta?.text));
  ok(
    "the generated translation is done, final-mode and carries the transcript revision",
    historyTa.every((t) => t.translations.ta.status === "done" && t.translations.ta.mode === "final" && t.translations.ta.revision === 2)
  );
  ok("the original text stays available for every reader", historyTa.every((t) => t.transcript.originalText));
  ok("turns keep their source-language tag for the reader-side comparison", historyTa.every((t) => t.speakerLanguage === "en"));

  // --- 3. Re-selecting the current language does no work ----------------------
  const repeat = await svc.generateHistoryLanguage({ actor: R, groupId: gid, language: "ta", limit: READER_HISTORY_LIMIT });
  ok("re-selecting the same language generates nothing", repeat.generated === 0);
  ok("...and calls no provider at all", translateCalls.length === before + 3);

  // --- 4. The speaker's own language is never self-translated -----------------
  const selfGen = await svc.generateHistoryLanguage({ actor: R, groupId: gid, language: "en", limit: READER_HISTORY_LIMIT });
  ok("a turn is never translated into the speaker's own language", selfGen.generated === 0);
  ok("...and no provider call is made for it", translateCalls.length === before + 3);

  // --- 5. Backfill is bounded by the requested limit --------------------------
  await speakAndFinalize(svc, admin, gid, A, "s4", "fourth one");
  await speakAndFinalize(svc, admin, gid, A, "s5", "fifth one");
  await speakAndFinalize(svc, admin, gid, A, "s6", "sixth one");
  const bounded = await svc.generateHistoryLanguage({ actor: R, groupId: gid, language: "hi", limit: 2 });
  ok("history generation is bounded by the requested limit", bounded.generated === 2);

  // --- 6. Only FINAL turns are catalysed; a live turn keeps its own pass ------
  const liveFloor = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: liveFloor.turnId, sessionId: "live1" });
  await svc.snapshot({ actor: A, groupId: gid, turnId: liveFloor.turnId, sessionId: "live1", revision: 1, originalText: "still talking" });
  await svc.generateHistoryLanguage({ actor: R, groupId: gid, language: "vi", limit: READER_HISTORY_LIMIT });
  const after = await svc.listTurns({ actor: R, groupId: gid });
  const live = after.find((t) => t.turnId === liveFloor.turnId);
  ok("a recording turn is not catalysed by a history request", live.state === "recording" && live.translations.vi === undefined);
  ok("finalized turns still receive the requested language", after.filter((t) => t.state === "final").every((t) => t.translations.vi?.text));
  ok("the live turn keeps its original text while it is speaking", live.transcript.originalText === "still talking");

  // --- 7. Authorization of the generate-on-demand call ------------------------
  const outsider = await mkUser({ language: "ta", displayName: "Outsider" });
  ok(
    "a non-member cannot catalyse translations for the room",
    await expectStatus(() => svc.generateHistoryLanguage({ actor: outsider, groupId: gid, language: "ta" }), 403)
  );
  const observer = await mkUser({ role: "admin", language: "ta", displayName: "AdminB" });
  ok(
    "a system admin (who may observe any room) can",
    (await svc.generateHistoryLanguage({ actor: observer, groupId: gid, language: "ta" })).language === "ta"
  );

  // --- 8. Pure helpers: normalization, profile lock, empty-room + no-op guards -
  ok("normalizeLanguage trims and lowercases", normalizeLanguage("  TA ") === "ta");
  ok("normalizeLanguage tolerates non-strings", normalizeLanguage(null) === "" && normalizeLanguage(7) === "");
  ok(
    "the saved profile language is the ONLY source: a stray override is ignored",
    resolveReaderLanguage({ chosen: "hi", profile: "en" }) === "en"
  );
  ok("the profile language is normalized for DB keys and requests", resolveReaderLanguage({ profile: "BN" }) === "bn");
  ok("a missing profile language falls back to English defensively", resolveReaderLanguage({}) === "en");
  ok("switching to a different language requests history", shouldRequestHistory({ groupId: "g1", language: "TA", previous: "bn" }) === true);
  ok("re-selecting the current language is a no-op", shouldRequestHistory({ groupId: "g1", language: "bn", previous: "bn" }) === false);
  ok(
    "no request without an open group or a target language",
    shouldRequestHistory({ groupId: "", language: "ta", previous: "bn" }) === false &&
      shouldRequestHistory({ groupId: "g1", language: "", previous: "bn" }) === false
  );
  // A room with nothing FINALIZED has nothing to backfill, so asking would only spend the
  // strict `history` rate limit (5/min) — which is what produced 429s on new rooms.
  ok("a fresh/empty room has no history to prepare", hasHistoryToPrepare({ turns: [] }) === false);
  ok(
    "...nor does a missing or non-array transcript",
    hasHistoryToPrepare({}) === false && hasHistoryToPrepare({ turns: null }) === false
  );
  ok(
    "a room where nobody has finished speaking yet has nothing to prepare",
    hasHistoryToPrepare({ turns: [{ state: "recording" }, { state: "recording" }] }) === false
  );
  ok(
    "one finalized turn is enough to justify a backfill",
    hasHistoryToPrepare({ turns: [{ state: "recording" }, { state: "final" }] }) === true
  );

  // --- 9. The request shape matches the server route --------------------------
  const reqShape = historyLanguageRequest({ groupId: "abc", language: "TA" });
  ok("request targets POST /groups/<id>/history-language", reqShape.path === "/groups/abc/history-language" && reqShape.method === "POST");
  const reqBody = JSON.parse(reqShape.body);
  ok("request sends the normalized language and a bounded limit", reqBody.language === "ta" && reqBody.limit === READER_HISTORY_LIMIT);
  ok("the group id is URL-encoded in the path", historyLanguagePath("a/b") === "/groups/a%2Fb/history-language");

  // --- 10. Backfill paging stays bounded -------------------------------------
  ok("a full page may continue", nextHistoryPage({ generated: READER_HISTORY_LIMIT, page: 0 }) === true);
  ok("a short page stops immediately", nextHistoryPage({ generated: READER_HISTORY_LIMIT - 1, page: 0 }) === false);
  ok("the page cap is never exceeded", nextHistoryPage({ generated: READER_HISTORY_LIMIT, page: READER_HISTORY_MAX_PAGES - 1 }) === false);

  // --- 11. Status text -------------------------------------------------------
  const notice = readerLanguageNotice({ generated: 3, language: "ta" });
  ok("a backfill is announced for the reader's language", notice.includes("3") && notice.includes("TA"));
  ok("a single prepared turn is announced in the singular", readerLanguageNotice({ generated: 1, language: "ta" }).includes("1 older turn in"));
  ok(
    "nothing to prepare stays silent",
    readerLanguageNotice({ generated: 0, language: "ta" }) === "" && readerLanguageNotice({ failed: true, language: "ta" }) === ""
  );

  // --- 12. A backfill must not clobber realtime state or the cursor ----------
  const localFinal = { turnId: 2, state: "final", transcript: { originalText: "two", transcriptRevision: 5 }, translations: { bn: { text: "T-bn", revision: 5 } }, updatedAt: "2020-01-01T00:00:05.000Z" };
  const liveRecording = { turnId: 3, state: "recording", transcript: { originalText: "live", transcriptRevision: 1 }, translations: {}, updatedAt: "2020-01-01T00:00:06.000Z" };
  const refetched = { turnId: 2, state: "final", transcript: { originalText: "two", transcriptRevision: 5 }, translations: { bn: { text: "T-bn", revision: 5 }, ta: { text: "T-ta", revision: 5 } }, updatedAt: "2020-01-01T00:00:07.000Z" };
  const merged = mergeTurns([localFinal, liveRecording], [refetched]);
  const mergedTwo = merged.find((t) => t.turnId === 2);
  ok("a switch keeps a live recording turn the re-fetch did not return", merged.some((t) => t.turnId === 3 && t.state === "recording"));
  ok("...and keeps the previously readable language", mergedTwo.translations.bn.text === "T-bn");
  ok("...and adds the newly generated language", mergedTwo.translations.ta.text === "T-ta");
  ok("...and keeps the source transcript", mergedTwo.transcript.originalText === "two");
  ok("...and turn order stays monotonic for the reconnect cursor", merged.map((t) => t.turnId).join(",") === "2,3");
  const realtimeLater = { turnId: 2, state: "final", transcript: { originalText: "two", transcriptRevision: 6 }, translations: { ta: { text: "T-ta-v2", revision: 6 } }, updatedAt: "2020-01-01T00:00:08.000Z" };
  const both = mergeTurns(merged, [realtimeLater]);
  const bothTwo = both.find((t) => t.turnId === 2);
  ok("a newer realtime revision still wins after the switch", bothTwo.transcript.transcriptRevision === 6 && bothTwo.translations.ta.text === "T-ta-v2");
  ok("...and the language fetched from history stays intact", bothTwo.translations.bn.text === "T-bn");
  const staleFetch = { turnId: 2, state: "recording", transcript: { originalText: "two", transcriptRevision: 4 }, translations: { bn: { text: "T-bn-old", revision: 4 } }, updatedAt: "2020-01-01T00:00:09.000Z" };
  const guarded = mergeTurns(both, [staleFetch]).find((t) => t.turnId === 2);
  ok(
    "a stale fetch cannot downgrade a finalized turn",
    guarded.state === "final" && guarded.transcript.transcriptRevision === 6 && guarded.translations.bn.text === "T-bn"
  );

  report("groups.reader-language (mocked)");
};

main();
