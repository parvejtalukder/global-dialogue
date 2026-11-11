// Authorization race rechecks (MOCKED).
import { mk, ok, report } from "./harness.mjs";

const main = async () => {
  const { svc, mkUser, asAdmin, expectStatus } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Races", rules: "R" });
  const gid = group._id;

  const addMember = async (user) => {
    await svc.requestJoin({ actor: user, groupId: gid });
    const reqs = await svc.listJoinRequests({ actor: admin, groupId: gid });
    const r = reqs.find((x) => x.userId === String(user._id));
    return svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: r._id, approve: true });
  };
  await addMember(A);
  await addMember(B);

  // 1. Duplicate approval is idempotent and adds the member once.
  const reqs = await svc.listJoinRequests({ actor: admin, groupId: gid });
  const C = await mkUser({ language: "hi", displayName: "C" });
  await svc.requestJoin({ actor: C, groupId: gid });
  const pending = await svc.listJoinRequests({ actor: admin, groupId: gid });
  const reqC = pending.find((x) => x.userId === String(C._id));
  const first = await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: reqC._id, approve: true });
  const second = await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: reqC._id, approve: true });
  const members = await svc.listMembers({ actor: admin, groupId: gid });
  ok("duplicate approval returns idempotent", first.state === "approved" && second.idempotent === true);
  ok("member is added exactly once", members.filter((m) => m.userId === String(C._id)).length === 1);

  // 2. Grant vs removal: removal during/after a grant releases the floor.
  const gr = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.removeMember({ actor: admin, groupId: gid, userId: String(A._id) });
  ok("removal after grant releases the floor", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended");
  ok("granting to a removed member is rejected (404)", await expectStatus(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) }), 404));

  // 3. Update vs revoke: no fresh content from a revoked turn.
  await addMember(A);
  const gf = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: gf.turnId, sessionId: "r1" });
  await svc.snapshot({ actor: A, groupId: gid, turnId: gf.turnId, sessionId: "r1", revision: 1, originalText: "ok" });
  await svc.endTurn({ actor: admin, groupId: gid, turnId: gf.turnId });
  ok("update after revoke is rejected (403)", await expectStatus(() => svc.snapshot({ actor: A, groupId: gid, turnId: gf.turnId, sessionId: "r1", revision: 2, originalText: "nope" }), 403));

  // 4. Reconnect after removal: all member-only operations are denied.
  await svc.removeMember({ actor: admin, groupId: gid, userId: String(B._id) });
  ok("removed member cannot read the group (403)", await expectStatus(() => svc.getGroup({ actor: B, groupId: gid }), 403));
  ok("removed member cannot raise a hand (403)", await expectStatus(() => svc.raiseHand({ actor: B, groupId: gid }), 403));
  ok("removed member cannot generate history language (403)", await expectStatus(() => svc.generateHistoryLanguage({ actor: B, groupId: gid, language: "en" }), 403));

  report("groups.races (mocked)");
};

main();
