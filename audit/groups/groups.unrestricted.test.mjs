// GROUP ACTIONS ARE UNRESTRICTED (deliberate product decision).
//
// The per-action sliding windows (join / hand / floor / update / history) and their
// Redis-backed shared variant were REMOVED, so a room action can never answer 429 and
// never waits on a request count. This suite is the contract for that: every burst below
// is LARGER than the budget that used to exist, and none of it is throttled — while the
// real work (DB writes, socket events, translations) still happens on every call.
//
// Domain refusals (a floor that is already taken, an expired turn) are expected and are
// explicitly NOT 429s.
import { mk, ok, report } from "./harness.mjs";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

// Runs `times` calls, tolerating any DOMAIN refusal, and reports what happened.
const burst = async (fn, times) => {
  const result = { calls: times, ok: 0, throttled: 0, other: 0, throttledStatus: null };
  for (let i = 0; i < times; i += 1) {
    try {
      await fn(i);
      result.ok += 1;
    } catch (error) {
      if (error?.status === 429) {
        result.throttled += 1;
        result.throttledStatus = error.message;
      } else {
        result.other += 1;
      }
    }
  }
  return result;
};

const main = async () => {
  const { svc, db, emissions, translateCalls, mkUser, asAdmin } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Unrestricted", rules: "R" });
  const gid = group._id;

  // --- 1. Join requests: 30 in one sitting (the old budget was 20) -----------
  const joins = await burst(() => svc.requestJoin({ actor: A, groupId: gid }), 30);
  ok("30 join requests in a row are never throttled", joins.throttled === 0 && joins.ok === 30);
  const pendingCount = await db.collection("group_join_requests").countDocuments({ groupId: group._id, userId: A._id });
  ok("...and they still converge on ONE idempotent record (work, not spam)", pendingCount === 1);
  await join(svc, admin, gid, A);
  await join(svc, admin, gid, B);

  // --- 2. Hands: 50 raise + 50 lower (the old budget was 20) ----------------
  const raises = await burst(() => svc.raiseHand({ actor: A, groupId: gid }), 50);
  ok("50 hand raises are never throttled", raises.throttled === 0 && raises.ok === 50);
  const handDocs = await db.collection("group_hands").countDocuments({ groupId: group._id, userId: A._id });
  ok("...and the queue still holds exactly one hand for the member", handDocs === 1);
  ok(
    "...and each raise still broadcasts to the room",
    emissions.filter((e) => e.event === "groupHands").length >= 50
  );
  const lowers = await burst(() => svc.lowerHand({ actor: A, groupId: gid }), 50);
  ok("50 hand lowers are never throttled", lowers.throttled === 0 && lowers.ok === 50);

  // --- 3. The update path: 200 snapshots (the old budget was 120) -----------
  await svc.raiseHand({ actor: A, groupId: gid });
  await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  const grantedTurnId = (await svc.getGroup({ actor: admin, groupId: gid })).floor.turnId;
  const recording = await svc.startRecording({ actor: A, groupId: gid, turnId: grantedTurnId, sessionId: "s1" });
  // startRecording answers { turn, speakerLanguage, floor } — the id lives on `turn`.
  const turnId = recording.turn.turnId;
  const updates = await burst(
    (i) => svc.snapshot({ actor: A, groupId: gid, turnId, sessionId: "s1", revision: i + 1, originalText: `chunk ${i}` }),
    200
  );
  ok("200 transcript snapshots are never throttled", updates.throttled === 0);
  ok("...and the accepted ones really wrote", updates.ok > 0);
  ok("...with no throttle among the domain refusals either", updates.other === 200 - updates.ok);

  // --- 4. Finalize + history backfill (the old history budget was 5) --------
  await svc.finalizeTurn({ actor: A, groupId: gid, turnId, sessionId: "s1", revision: 500, originalText: "one" });
  const history = await burst((i) => svc.generateHistoryLanguage({ actor: B, groupId: gid, language: i % 2 ? "hi" : "ta" }), 20);
  ok("20 history-language backfills are never throttled", history.throttled === 0 && history.ok === 20);
  ok("...and they really ran (the provider was called)", translateCalls.length > 0);

  // --- 5. Moderation + floor (the old floor budget was 30) ------------------
  const clears = await burst(() => svc.clearHands({ actor: admin, groupId: gid }), 40);
  ok("40 clear-hands calls are never throttled", clears.throttled === 0 && clears.ok === 40);
  const drops = await burst(() => svc.lowerHandOf({ actor: admin, groupId: gid, userId: String(A._id) }), 40);
  ok("40 drop-from-queue calls are never throttled", drops.throttled === 0);
  const grants = await burst(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) }), 35);
  ok("35 floor grants are never throttled (a taken floor is a domain refusal, not a 429)", grants.throttled === 0);
  ok("...and the domain guard is the only thing that refused any of them", grants.ok + grants.other === 35);
  const finalizes = await burst(() => svc.finalizeTurn({ actor: B, groupId: gid, turnId, sessionId: "s9", revision: 9, originalText: "late" }), 10);
  ok("10 repeated finalizes are never throttled", finalizes.throttled === 0);

  report("groups.unrestricted (mocked)");
};

main();
