// Speaking lease + heartbeat + start-deadline (MOCKED, controllable clock).
import { mk, ok, report } from "./harness.mjs";

const approve = async (svc, admin, groupId, user) => {
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  let clock = new Date("2024-01-01T00:00:00Z");
  const advance = (ms) => {
    clock = new Date(clock.getTime() + ms);
  };
  const { svc, mkUser, asAdmin, expectStatus } = mk({ now: () => clock });
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Lease", rules: "R" });
  const gid = group._id;
  await svc.requestJoin({ actor: A, groupId: gid });
  await approve(svc, admin, gid, A);
  await svc.requestJoin({ actor: B, groupId: gid });
  await approve(svc, admin, gid, B);

  // 1. granted-but-not-started deadline.
  const g1 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  const d1 = (await svc.getGroup({ actor: admin, groupId: gid })).floor;
  ok("grant records a start deadline", d1.state === "granted" && Boolean(d1.grantDeadlineAt));
  advance(21000); // past the 20s deadline
  ok("starting after the deadline is rejected (409)", await expectStatus(() => svc.startRecording({ actor: A, groupId: gid, turnId: g1.turnId, sessionId: "s1" }), 409));
  ok("deadline release left the floor idle", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended");

  // 2. recording lease + explicit heartbeat.
  const g2 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: g2.turnId, sessionId: "s2" });
  const l2 = (await svc.getGroup({ actor: admin, groupId: gid })).floor;
  ok("recording sets a lease", l2.state === "recording" && Boolean(l2.leaseExpiresAt));
  advance(10000);
  const hb = await svc.heartbeat({ actor: A, groupId: gid, turnId: g2.turnId, sessionId: "s2" });
  ok("heartbeat renews the lease", new Date(hb.leaseExpiresAt).getTime() > new Date(l2.leaseExpiresAt).getTime());
  // brief silence (no transcript) between heartbeats must NOT release the floor
  advance(10000);
  ok("brief silence with heartbeat keeps the floor", (await svc.recoverStale({ groupId: gid })) === 0);
  ok("still recording after silence", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "recording");

  // 3. expired lease is recovered.
  advance(16000); // past the renewed lease, no heartbeat
  const recovered = await svc.recoverStale({ groupId: gid });
  ok("expired recording lease is recovered", recovered === 1);
  ok("floor released after lease expiry", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended");

  // 4. stale heartbeat after transfer is rejected.
  const g3 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: g3.turnId, sessionId: "s3" });
  const transferred = await svc.transferFloor({ actor: admin, groupId: gid, turnId: g3.turnId, toUserId: String(B._id) });
  ok("heartbeat for a superseded turn is rejected (403)", await expectStatus(() => svc.heartbeat({ actor: A, groupId: gid, turnId: g3.turnId, sessionId: "s3" }), 403));
  await svc.endTurn({ actor: admin, groupId: gid, turnId: transferred.turnId });

  // 5. revoked (ended) turn cannot renew.
  const g4 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) });
  await svc.startRecording({ actor: B, groupId: gid, turnId: g4.turnId, sessionId: "b1" });
  await svc.endTurn({ actor: admin, groupId: gid, turnId: g4.turnId });
  ok("heartbeat after revoke is rejected (403)", await expectStatus(() => svc.heartbeat({ actor: B, groupId: gid, turnId: g4.turnId, sessionId: "b1" }), 403));

  // 6. removed member cannot renew.
  const g5 = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: g5.turnId, sessionId: "a5" });
  await svc.removeMember({ actor: admin, groupId: gid, userId: String(A._id) });
  ok("removed member cannot renew (403)", await expectStatus(() => svc.heartbeat({ actor: A, groupId: gid, turnId: g5.turnId, sessionId: "a5" }), 403));
  ok("removal released the floor", (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended");

  report("groups.lease (mocked)");
};

main();
