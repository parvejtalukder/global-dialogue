// TURN-ID TYPE CONTRACT (route -> service).
//
// `turnId` is the ONLY group identifier delivered through a URL PATH, and the server stores it
// as a NUMBER (the per-group counter in `counters`). MongoDB compares types strictly, so a
// STRING turn id from `rest[0]` matched NOTHING. That is exactly the operator-visible failure
// this suite locks down:
//   heartbeat        -> 403 "This speaking turn is no longer active."   (reported as a
//                       "session id mismatch", but the session id was correct all along)
//   snapshot/finalize-> 404 "Turn not found."
//   end/transfer     -> 409 "That turn is no longer active."
//   interrupt        -> 200 with NO EFFECT (the floor stayed held — worse than an error)
//
// Every externally supplied turn id is now normalized at the service boundary, so the route
// keeps passing `rest[0]` verbatim. These checks drive the ROUTE-STYLE string ids through the
// whole lifecycle, and re-assert that normalization widens NO authorization.
import { mk, ok, report } from "./harness.mjs";

const status = async (fn) => {
  try {
    await fn();
    return 200;
  } catch (error) {
    return error?.status ?? `throw:${error?.message}`;
  }
};

// Like `status`, but keeps the resolved value — so a regression produces a clean FAIL line
// instead of an unhandled rejection that would abort the whole suite.
const outcome = async (fn) => {
  try {
    return { code: 200, value: await fn() };
  } catch (error) {
    return { code: error?.status ?? `throw:${error?.message}`, value: null };
  }
};

const main = async () => {
  const { svc, mkUser, asAdmin } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const group = await svc.createGroup({ actor: admin, name: "TurnIds", rules: "R" });
  const gid = group._id;
  for (const user of [A, B]) {
    await svc.requestJoin({ actor: user, groupId: gid });
    const reqs = await svc.listJoinRequests({ actor: admin, groupId: gid });
    await svc.decideJoinRequest({
      actor: admin,
      groupId: gid,
      requestId: reqs.find((r) => r.userId === String(user._id))._id,
      approve: true,
    });
  }

  // ---- 1. the id is numeric, and the route hands it back as a STRING ------------------
  const floor = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  ok("a granted turn id is NUMERIC (the per-group counter)", typeof floor.turnId === "number");
  const routeId = String(floor.turnId); // exactly what `rest[0]` contains in the route
  ok(
    "the route-style id is a STRING of the same value",
    typeof routeId === "string" && Number(routeId) === floor.turnId
  );

  // ---- 2. the speech lifecycle must accept the route-style id -------------------------
  const sessionId = "route-session-1";
  ok(
    "start recording accepts the route-style (string) turn id",
    (await status(() => svc.startRecording({ actor: A, groupId: gid, turnId: routeId, sessionId }))) === 200
  );
  ok(
    "heartbeat accepts the route-style turn id (was 403)",
    (await status(() => svc.heartbeat({ actor: A, groupId: gid, turnId: routeId, sessionId }))) === 200
  );
  ok(
    "the numeric form keeps working too (no regression for internal callers)",
    (await status(() => svc.heartbeat({ actor: A, groupId: gid, turnId: floor.turnId, sessionId }))) === 200
  );
  const snap = await outcome(() =>
    svc.snapshot({
      actor: A,
      groupId: gid,
      turnId: routeId,
      sessionId,
      revision: 1,
      originalText: "hello",
    })
  );
  ok(
    "snapshot accepts the route-style turn id (was 404)",
    snap.code === 200 &&
      snap.value?.outcome === "accepted" &&
      snap.value?.turn?.transcript?.originalText === "hello"
  );

  // ---- 3. normalization must NOT widen authorization ----------------------------------
  ok(
    "a WRONG session id is still refused (403) — the session guard is intact",
    (await status(() => svc.heartbeat({ actor: A, groupId: gid, turnId: routeId, sessionId: "not-mine" }))) === 403
  );
  ok(
    "an UNKNOWN turn id is still refused (403) — normalization grants nothing",
    (await status(() => svc.heartbeat({ actor: A, groupId: gid, turnId: String(floor.turnId + 99), sessionId }))) === 403
  );
  ok(
    "a non-numeric (legacy) id is tolerated, not a crash",
    (await status(() => svc.heartbeat({ actor: A, groupId: gid, turnId: "legacy-t1", sessionId }))) === 403
  );

  await runRest({ svc, gid, admin, A, B, floor });
  report("groups.turn-id (route-style ids)");
};

// ---- 4. interrupt must ACT (it used to answer 200 and change nothing) ----------------
const runRest = async ({ svc, gid, admin, A, B, floor }) => {
  const routeId = String(floor.turnId);
  ok(
    "interrupt with the route-style id is accepted",
    (await status(() => svc.interruptTurn({ actor: A, groupId: gid, turnId: routeId }))) === 200
  );
  const afterInterrupt = await svc.getGroup({ actor: admin, groupId: gid });
  ok(
    "…and it really RELEASES the floor (the old silent 200 no-op is gone)",
    afterInterrupt.floor.state === "ended" && afterInterrupt.floor.speakerId === null
  );

  // ---- 5. finalize with the route-style id -------------------------------------------
  const g2 = await outcome(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) }));
  ok("a new turn can be granted once the interrupt released the floor", g2.code === 200 && g2.value?.state === "granted");
  const routeId2 = String(g2.value?.turnId ?? "");
  await status(() => svc.startRecording({ actor: B, groupId: gid, turnId: routeId2, sessionId: "b-1" }));
  const finalized = await outcome(() =>
    svc.finalizeTurn({
      actor: B,
      groupId: gid,
      turnId: routeId2,
      sessionId: "b-1",
      revision: 1,
      originalText: "hi there",
    })
  );
  ok(
    "finalize accepts the route-style turn id (was 404)",
    finalized.code === 200 && finalized.value?.outcome === "final" && finalized.value?.turn?.state === "final"
  );
  ok(
    "…and the floor is released after finalize",
    (await svc.getGroup({ actor: admin, groupId: gid })).floor.state === "ended"
  );

  // ---- 6. moderator actions on an EXTERNALLY supplied (string) id ---------------------
  const g3 = await outcome(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) }));
  const routeId3 = String(g3.value?.turnId ?? "");
  await status(() => svc.startRecording({ actor: A, groupId: gid, turnId: routeId3, sessionId: "a-3" }));
  ok(
    "endTurn accepts the route-style id (was 409)",
    (await status(() => svc.endTurn({ actor: admin, groupId: gid, turnId: routeId3 }))) === 200
  );
  ok(
    "…and that turn is finalized as 'ended'",
    (await svc.listTurns({ actor: admin, groupId: gid })).some(
      (t) => String(t.turnId) === routeId3 && t.finalizeReason === "ended"
    )
  );

  const g4 = await outcome(() => svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) }));
  const routeId4 = String(g4.value?.turnId ?? "");
  await status(() => svc.startRecording({ actor: A, groupId: gid, turnId: routeId4, sessionId: "a-4" }));
  const transfer = await outcome(() =>
    svc.transferFloor({
      actor: admin,
      groupId: gid,
      turnId: routeId4,
      toUserId: String(B._id),
    })
  );
  ok(
    "transferFloor accepts the route-style id (was 409) and moves the floor with a NEW numeric id",
    transfer.code === 200 &&
      transfer.value?.speakerId === String(B._id) &&
      typeof transfer.value?.turnId === "number" &&
      transfer.value.turnId > Number(routeId4)
  );
};

main();
