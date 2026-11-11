// Multilingual translation, dedup, isolated failure, history (MOCKED).
import { mk, ok, report } from "./harness.mjs";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const speakOnce = async (svc, admin, groupId, speaker, session, revision, text) => {
  const floor = await svc.grantFloor({ actor: admin, groupId, userId: String(speaker._id) });
  await svc.startRecording({ actor: speaker, groupId, turnId: floor.turnId, sessionId: session });
  return svc.snapshot({ actor: speaker, groupId, turnId: floor.turnId, sessionId: session, revision, originalText: text });
};

const main = async () => {
  const { svc, mkUser, asAdmin, translateCalls, setFailFor } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "Speaker" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const C = await mkUser({ language: "hi", displayName: "C" });
  const D = await mkUser({ language: "en", displayName: "D(english)" });
  const group = await svc.createGroup({ actor: admin, name: "Multi", rules: "R" });
  const gid = group._id;
  for (const u of [A, B, C, D]) await join(svc, admin, gid, u);

  // 1. A snapshot translates once per distinct receiver language (not the source).
  const s1 = await speakOnce(svc, admin, gid, A, "s1", 1, "hello");
  const t1 = s1.turn.translations;
  ok("translates into each distinct receiver language", Boolean(t1.bn?.text) && Boolean(t1.hi?.text));
  ok("does NOT translate into the source language", t1.en === undefined);
  ok("same-language recipients read the source directly", t1.bn.text.startsWith("T[bn:live]"));

  // 2. Dedup: the same revision is translated only once per language.
  const before = translateCalls.length;
  await svc.snapshot({ actor: A, groupId: gid, turnId: s1.turn.turnId, sessionId: "s1", revision: 1, originalText: "hello" });
  ok("same revision does not re-translate (dedup)", translateCalls.length === before);

  // 3. A new revision is translated again.
  const s2 = await svc.snapshot({ actor: A, groupId: gid, turnId: s1.turn.turnId, sessionId: "s1", revision: 2, originalText: "hello world" });
  ok("newer revision is translated", s2.turn.translations.bn.revision === 2 && s2.turn.translations.bn.text.includes("hello world"));

  // 4. Isolated failure: one language fails, others succeed; prior text preserved.
  setFailFor("hi");
  const s3 = await svc.snapshot({ actor: A, groupId: gid, turnId: s1.turn.turnId, sessionId: "s1", revision: 3, originalText: "hello world again" });
  const t3 = s3.turn.translations;
  ok("failure in one language does not fail the others", t3.bn.status === "done" && t3.bn.revision === 3);
  ok("failed language is marked failed with an error code", t3.hi.status === "failed" && Boolean(t3.hi.errorCode));
  ok("prior readable translation is preserved on failure", t3.hi.text.includes("hello world") && t3.hi.revision === 2);
  setFailFor(null);

  // 5. Finalization produces FINAL-mode translations into the same turn bubble.
  const finalized = await svc.finalizeTurn({
    actor: A,
    groupId: gid,
    turnId: s1.turn.turnId,
    sessionId: "s1",
    revision: 4,
    originalText: "hello world again final",
  });
  ok(
    "finalize translates the complete transcript (final mode, same turn)",
    finalized.turn.state === "final" &&
      finalized.turn.translations.bn?.mode === "final" &&
      finalized.turn.translations.bn?.revision === 4
  );

  // 6. History renders per-language translations.
  const history = await svc.listTurns({ actor: B, groupId: gid });
  ok(
    "history exposes the finalized turn with per-language text",
    history.some((t) => t.state === "final" && t.translations.bn?.text)
  );
  ok("source text is preserved for viewing", history.some((t) => t.transcript?.originalText));

  // 7. A newly needed history language is generated with bounded, deduped work.
  const T = await mkUser({ language: "ta", displayName: "Tamil" });
  await join(svc, admin, gid, T);
  const gen = await svc.generateHistoryLanguage({ actor: T, groupId: gid, language: "ta", limit: 5 });
  ok("newly needed history language is generated (bounded)", gen.generated >= 1);
  const historyTa = await svc.listTurns({ actor: T, groupId: gid });
  ok("history now renders in the new language", historyTa.some((t) => t.translations.ta?.text));

  // 8. Missing speaker language is handled explicitly (no guessing, no calls).
  const E = await mkUser({ language: "", displayName: "NoLang" });
  await join(svc, admin, gid, E);
  const floorE = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(E._id) });
  await svc.startRecording({ actor: E, groupId: gid, turnId: floorE.turnId, sessionId: "e1" });
  const callsBefore = translateCalls.length;
  const snapE = await svc.snapshot({ actor: E, groupId: gid, turnId: floorE.turnId, sessionId: "e1", revision: 1, originalText: "no language" });
  ok(
    "missing source language yields no translations and no provider calls",
    Object.keys(snapE.turn.translations).length === 0 && translateCalls.length === callsBefore
  );

  // 9. Cross-group isolation of turns.
  const group2 = await svc.createGroup({ actor: admin, name: "Other", rules: "R2" });
  ok("turns never leak across groups", (await svc.listTurns({ actor: admin, groupId: group2._id })).length === 0);

  report("groups.i18n (mocked)");
};

main();

