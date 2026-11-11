// Direct-mode + DM regression protection (MOCKED). The queue stays OFF by
// default, so the running app keeps its in-process behavior; group translation
// in direct mode still runs inline and emits to the group room.
import { mk, ok, report } from "./harness.mjs";
import { queueEnabled, requestTranslation } from "../../src/lib/queue/executor.js";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  // The default (no env opt-in) MUST keep the queue disabled.
  delete process.env.TRANSLATION_QUEUE;
  ok("the translation queue is OFF by default", queueEnabled() === false);

  // With the queue disabled and no direct path, the executor never calls a
  // provider (no silent per-call fallback).
  const disabled = await requestTranslation(
    { kind: "GROUP_TURN", groupId: "g", turnId: 1, language: "bn", revision: 1, mode: "live" },
    {}
  );
  ok("queue-disabled executor does not translate", disabled.outcome === "disabled");

  // ---- direct-mode group translation still runs inline ---------------------
  const { svc, mkUser, asAdmin, translateCalls, emissions } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Direct", rules: "R" });
  const gid = group._id;
  await join(svc, admin, gid, A);
  await join(svc, admin, gid, B);

  const floor = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1" });
  const snap = await svc.snapshot({
    actor: A,
    groupId: gid,
    turnId: floor.turnId,
    sessionId: "s1",
    revision: 1,
    originalText: "hello",
  });
  ok("direct mode translates inline (provider called)", translateCalls.length >= 1);
  ok("direct mode stored the translated text on the turn", Boolean(snap.turn.translations.bn?.text));
  ok(
    "direct mode emits groupTurn to the group room",
    emissions.some((e) => e.event === "groupTurn" && e.room === `group:${gid}`)
  );

  report("groups.regression (mocked)");
};

main();
