// Floor ownership, hands, turn lifecycle, revocation (MOCKED).
import { mk, ok, report } from "./harness.mjs";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  const { svc, mkUser, asAdmin, expectStatus, emissions, db } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const C = await mkUser({ language: "hi", displayName: "C" });
  const group = await svc.createGroup({ actor: admin, name: "Voice", rules: "R" });
  const gid = group._id;
  await join(svc, admin, gid, A);
  await join(svc, admin, gid, B);
  await join(svc, admin, gid, C);

  // 1. Hands: raise is idempotent, order is stable, lower, raise again.
  await svc.raiseHand({ actor: A, groupId: gid });
  await svc.raiseHand({ actor: A, groupId: gid });
  await svc.raiseHand({ actor: B, groupId: gid });
  const hands = await svc.listHands({ actor: A, groupId: gid });
  ok("duplicate raise keeps a single ordered hand", hands.length === 2 && hands[0].userId === String(A._id));
  await svc.lowerHand({ actor: A, groupId: gid });
  ok("lower hand works before selection", (await svc.listHands({ actor: A, groupId: gid })).length === 1);
  await svc.raiseHand({ actor: A, groupId: gid });
  ok("can raise again after lowering", (await svc.listHands({ actor: A, groupId: gid })).length === 2);

  // 2. Simultaneous grants => exactly one speaker (atomic).
  const results = await Promise.allSettled([
    svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) }),
    svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) }),
  ]);
  const won = results.filter((r) => r.status === "fulfilled");
  ok("simultaneous grants produce exactly one speaker", won.length === 1);
  const floor = (await svc.getGroup({ actor: admin, groupId: gid })).floor;
  const firstSpeaker = floor.speakerId;
  ok("floor granted to a single member, not recording yet", floor.state === "granted" && Boolean(firstSpeaker));
  ok("granting again while held is rejected (409)", await expectStatus(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(C._id) }), 409));
  ok("the granted member's hand was lowered", !(await svc.listHands({ actor: admin, groupId: gid })).some((h) => h.userId === firstSpeaker));

  // 3. The chosen member must explicitly start recording.
  const holder = firstSpeaker === String(A._id) ? A : B;
  const other = firstSpeaker === String(A._id) ? B : A;
  const turnId = floor.turnId;
  ok("a non-holder cannot start recording (403)", await expectStatus(() => svc.startRecording({ actor: other, groupId: gid, turnId, sessionId: "s-other" }), 403));
  const started = await svc.startRecording({ actor: holder, groupId: gid, turnId, sessionId: "s1" });
  ok("holder starts recording; state flips to recording", started.turn.state === "recording");
  // The CREATE response is the contract the client depends on for EVERY later call: it stores
  // `data.turn.turnId` and addresses PATCH/heartbeat/finalize/interrupt with it verbatim.
  ok(
    "the create response carries the authoritative turn id (client-facing contract)",
    String(started.turn.turnId) === String(turnId) && String(started.floor.turnId) === String(turnId)
  );
  ok("a second device/session on the same turn is rejected (409)", await expectStatus(() => svc.startRecording({ actor: holder, groupId: gid, turnId, sessionId: "s2" }), 409));
  ok("same session restart is idempotent", (await svc.startRecording({ actor: holder, groupId: gid, turnId, sessionId: "s1" })).turn.state === "recording");

  // 4. Snapshots: authorized only for the holder/session; monotonic revisions.
  const snap1 = await svc.snapshot({ actor: holder, groupId: gid, turnId, sessionId: "s1", revision: 1, originalText: "hello" });
  ok("owner snapshot accepted", snap1.outcome === "accepted" && snap1.turn.transcript.originalText === "hello");
  ok("same revision is idempotent", (await svc.snapshot({ actor: holder, groupId: gid, turnId, sessionId: "s1", revision: 1, originalText: "hello" })).outcome === "idempotent");
  ok("wrong session cannot update (403)", await expectStatus(() => svc.snapshot({ actor: holder, groupId: gid, turnId, sessionId: "sX", revision: 2, originalText: "x" }), 403));
  ok("non-holder cannot update (403)", await expectStatus(() => svc.snapshot({ actor: other, groupId: gid, turnId, sessionId: "s1", revision: 2, originalText: "x" }), 403));

  // 5. Transfer floor: new turn, old turn finalizes, old speaker blocked.
  const newFloor = await svc.transferFloor({ actor: admin, groupId: gid, turnId, toUserId: String(other._id) });
  ok("transfer moves the floor with a NEW monotonic turn id", newFloor.speakerId === String(other._id) && newFloor.turnId > turnId && newFloor.state === "granted");
  ok("late update on the OLD turn is rejected (403)", await expectStatus(() => svc.snapshot({ actor: holder, groupId: gid, turnId, sessionId: "s1", revision: 99, originalText: "late" }), 403));

  // 6. End turn finalizes and blocks further updates.
  const endFloor = await svc.endTurn({ actor: admin, groupId: gid, turnId: newFloor.turnId });
  ok("end turn releases the floor", endFloor.state === "ended");
  ok("updates after end are rejected (403)", await expectStatus(() => svc.snapshot({ actor: other, groupId: gid, turnId: newFloor.turnId, sessionId: "n1", revision: 5, originalText: "z" }), 403));

  // 7. Removal while holding the floor releases it and evicts sockets.
  const g2 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(C._id) });
  await svc.startRecording({ actor: C, groupId: gid, turnId: g2.turnId, sessionId: "c1" });
  await svc.removeMember({ actor: admin, groupId: gid, userId: String(C._id) });
  const afterRemoval = (await svc.getGroup({ actor: admin, groupId: gid })).floor;
  ok("removing the speaker releases the floor", afterRemoval.state === "ended");
  ok("removal evicts the member's connections from the group room", emissions.some((e) => e.socketsLeave === `group:${gid}`));
  ok("removed member can no longer raise a hand (403)", await expectStatus(() => svc.raiseHand({ actor: C, groupId: gid }), 403));

  // 8. Stale recovery releases an abandoned turn.
  const g3 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: g3.turnId, sessionId: "a1" });
  const recovered = await svc.recoverStale({ groupId: gid, nowMs: Date.now() + 60000 });
  ok("stale recording turn is recovered + finalized", recovered === 1);
  ok("floor released after stale recovery", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended");

  report("groups.floor (mocked)");
};

main();

