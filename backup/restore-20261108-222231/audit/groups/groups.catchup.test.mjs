// Group catch-up CURSOR semantics (MOCKED). The important case: a turn's CONTENT
// changes (e.g. a translation lands) WITHOUT its turnId increasing — the cursor
// must recover that, and must not re-deliver on the next page.
import { mk, ok, report } from "./harness.mjs";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  const { svc, db, mkUser, asAdmin, expectStatus } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "Catch", rules: "R" });
  const gid = group._id;
  await join(svc, admin, gid, A);
  await join(svc, admin, gid, B);

  const floor = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1" });
  await svc.snapshot({ actor: A, groupId: gid, turnId: floor.turnId, sessionId: "s1", revision: 1, originalText: "hello" });

  const turn = db.collection("group_turns").docs[0];
  ok("a turn exists for the snapshot", Boolean(turn) && turn.turnId === floor.turnId);
  if (!turn.updatedAt) turn.updatedAt = new Date();

  // ---- initial catch-up (no cursor) returns the existing turn ----------------
  {
    const res = await svc.listTurnsSince({ actor: B, groupId: gid, limit: 50 });
    ok("initial catch-up returns the turn", res.turns.length === 1 && res.turns[0].turnId === floor.turnId);
    ok("initial catch-up returns a cursor + hasMore flag", Boolean(res.nextCursor) && res.hasMore === false);
  }

  // ---- the OLD cursor must NOT re-deliver an unchanged turn -----------------
  const cursor = { updatedAt: turn.updatedAt, id: String(turn._id) };
  {
    const res = await svc.listTurnsSince({
      actor: B,
      groupId: gid,
      sinceUpdatedAt: cursor.updatedAt,
      sinceId: cursor.id,
      limit: 50,
    });
    ok("an unchanged turn is NOT re-delivered", res.turns.length === 0);
  }

  // ---- THE KEY CASE: the turn is UPDATED without a new turnId ---------------
  // (simulates a live/final translation landing on an already-known turn)
  turn.updatedAt = new Date(Date.now() + 5000);
  turn.translations = { bn: { text: "T:hello", revision: 1, status: "done" } };

  {
    const res = await svc.listTurnsSince({
      actor: B,
      groupId: gid,
      sinceUpdatedAt: cursor.updatedAt,
      sinceId: cursor.id,
      limit: 50,
    });
    ok("an UPDATED EXISTING turn IS recovered (turnId unchanged)", res.turns.length === 1);
    ok(
      "the recovered turn carries the new translation",
      res.turns[0]?.translations?.bn?.text === "T:hello"
    );
    ok("the recovered page advances the cursor", Boolean(res.nextCursor) && res.nextCursor.id === String(turn._id));
  }

  // ---- after consuming the new cursor, nothing is re-delivered --------------
  {
    const res = await svc.listTurnsSince({
      actor: B,
      groupId: gid,
      sinceUpdatedAt: turn.updatedAt,
      sinceId: String(turn._id),
      limit: 50,
    });
    ok("consuming the advanced cursor stops re-delivery", res.turns.length === 0);
  }

  // ---- same-timestamp tie-breaker (page boundary safety) -------------------
  {
    turn.updatedAt = new Date(Date.now() + 9000);
    const res = await svc.listTurnsSince({
      actor: B,
      groupId: gid,
      sinceUpdatedAt: turn.updatedAt,
      sinceId: String(turn._id),
      limit: 50,
    });
    ok("same timestamp + same id is not re-delivered", res.turns.length === 0);
  }

  // ---- legacy sinceTurnId cursor still works -------------------------------
  {
    const res = await svc.listTurnsSince({ actor: B, groupId: gid, sinceTurnId: 0, limit: 50 });
    ok("legacy sinceTurnId cursor still returns newer turns", res.turns.length === 1);
    const none = await svc.listTurnsSince({ actor: B, groupId: gid, sinceTurnId: floor.turnId, limit: 50 });
    ok("legacy cursor excludes already-known turns", none.turns.length === 0);
  }

  // ---- bounded + authorized -------------------------------------------------
  {
    const page = await svc.listTurnsSince({ actor: B, groupId: gid, limit: 1 });
    ok("limit is respected", page.turns.length <= 1);
    const outsider = await mkUser({ role: "reader", displayName: "Out" });
    ok(
      "a nonmember cannot use catch-up",
      await expectStatus(() => svc.listTurnsSince({ actor: outsider, groupId: gid, limit: 50 }), 403)
    );
  }

  report("groups.catchup (mocked)");
};

main();
