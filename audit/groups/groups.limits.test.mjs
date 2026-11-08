// Server-enforced group request limits (MOCKED). Stop/revoke must still work.
import { mk, ok, report } from "./harness.mjs";
import { makeGroupLimiter } from "../../src/lib/server/groupLimits.js";

const approve = async (svc, admin, groupId, user) => {
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  const limiter = makeGroupLimiter({
    join: { max: 2, windowMs: 60000 },
    hand: { max: 1, windowMs: 60000 },
    floor: { max: 1, windowMs: 60000 },
    update: { max: 1, windowMs: 60000 },
    history: { max: 1, windowMs: 60000 },
  });
  const { svc, mkUser, asAdmin, expectStatus } = mk({ rateLimit: (a) => limiter.check(a) });
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Limits", rules: "R" });
  const gid = group._id;

  // join: 2 allowed, 3rd -> 429
  await svc.requestJoin({ actor: A, groupId: gid });
  await svc.requestJoin({ actor: A, groupId: gid });
  ok("join limit -> 429 on the 3rd request", await expectStatus(() => svc.requestJoin({ actor: A, groupId: gid }), 429));
  await approve(svc, admin, gid, A);

  // hand: 1 allowed, 2nd -> 429
  ok("first raise allowed", (await svc.raiseHand({ actor: A, groupId: gid })).raised === true);
  ok("hand limit -> 429 on the 2nd raise", await expectStatus(() => svc.raiseHand({ actor: A, groupId: gid }), 429));

  // floor: 1 grant allowed, 2nd -> 429
  const floor = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  ok("first grant allowed", floor.state === "granted");
  ok("floor limit -> 429 on the 2nd grant", await expectStatus(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) }), 429));

  // update: 1 allowed, 2nd -> 429 (A holds the floor)
  await svc.startRecording({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1" });
  ok("first snapshot allowed", (await svc.snapshot({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1", revision: 1, originalText: "hi" })).outcome === "accepted");
  ok("update limit -> 429 on the 2nd snapshot", await expectStatus(() => svc.snapshot({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1", revision: 2, originalText: "hi again" }), 429));

  // history: 1 allowed, 2nd -> 429
  await svc.generateHistoryLanguage({ actor: A, groupId: gid, language: "bn" });
  ok("history limit -> 429 on the 2nd generation", await expectStatus(() => svc.generateHistoryLanguage({ actor: A, groupId: gid, language: "bn" }), 429));

  // Stop/revoke MUST remain available while the floor limit is exhausted.
  const ended = await svc.endTurn({ actor: admin, groupId: gid, turnId: floor.turnId });
  ok("End turn still works under load (revoke preserved)", ended.state === "ended");

  report("groups.limits (mocked)");
};

main();
