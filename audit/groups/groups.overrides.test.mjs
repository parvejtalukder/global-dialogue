// Admin hand-queue overrides + per-turn duration cap (MOCKED service), plus the pure
// client countdown helpers. Verifies that overrides are group-admin authorized, that
// clearing the queue NEVER ends the current turn, and that an over-time recording
// turn is auto-finalized/released by every touching request (lazy expiry).
import { mk, ok, report } from "./harness.mjs";
import {
  TURN_LIMIT_CHOICES_MS,
  TURN_WARN_MS,
  formatRemaining,
  turnCountdown,
  turnLimitLabel,
} from "../../src/lib/client/groupTimer.js";
import { TURN_LIMIT_MAX_MS, TURN_LIMIT_MIN_MS } from "../../src/lib/server/groups.js";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  // A controllable clock: the whole cap/lease behaviour is time-based, so tests must
  // own "now" instead of sleeping.
  let clock = Date.UTC(2026, 0, 1, 12, 0, 0);
  const advance = (ms) => {
    clock += ms;
  };
  const { svc, emissions, mkUser, asAdmin, expectStatus, translateCalls } = mk({ now: () => new Date(clock) });

  const admin = await asAdmin(); // system admin; creates the group (its group admin)
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });
  const C = await mkUser({ language: "hi", displayName: "C" });
  const group = await svc.createGroup({ actor: admin, name: "Moderated", rules: "R" });
  const gid = group._id;
  for (const u of [A, B, C]) await join(svc, admin, gid, u);

  const who = (hands) => hands.map((h) => h.userId).join(",");
  const handRows = async (actor) => svc.listHands({ actor, groupId: gid });
  const floorEmits = (reason) => emissions.filter((e) => e.event === "groupFloor" && e.payload?.reason === reason);

  // ======= A. ADMIN HAND-QUEUE OVERRIDES ====================================
  await svc.raiseHand({ actor: B, groupId: gid });
  await svc.raiseHand({ actor: C, groupId: gid });
  ok("the queue keeps raise order", who(await handRows(A)) === `${String(B._id)},${String(C._id)}`);

  // A plain member can never touch another member's hand.
  ok(
    "a member cannot remove another member's hand",
    await expectStatus(() => svc.lowerHandOf({ actor: B, groupId: gid, userId: String(C._id) }), 403)
  );
  ok("a member cannot clear the queue", await expectStatus(() => svc.clearHands({ actor: B, groupId: gid }), 403));
  ok("the queue is untouched by the rejected attempts", (await handRows(A)).length === 2);

  // The group admin (creator) CAN.
  const handsBefore = emissions.filter((e) => e.event === "groupHands").length;
  const removed = await svc.lowerHandOf({ actor: admin, groupId: gid, userId: String(C._id) });
  ok("a group admin removes a queued member", removed.removed === true && removed.userId === String(C._id));
  ok("...and only that member leaves the queue", who(await handRows(A)) === String(B._id));
  ok("...and a groupHands event is emitted", emissions.filter((e) => e.event === "groupHands").length === handsBefore + 1);

  // Idempotent + safe.
  const quiet = emissions.filter((e) => e.event === "groupHands").length;
  const again = await svc.lowerHandOf({ actor: admin, groupId: gid, userId: String(C._id) });
  ok("removing a member who is not queued is a safe no-op", again.removed === false);
  ok("...and emits nothing", emissions.filter((e) => e.event === "groupHands").length === quiet);
  ok("an invalid member id is rejected", await expectStatus(() => svc.lowerHandOf({ actor: admin, groupId: gid, userId: "nope" }), 400));

  // The speaker's hand is consumed by grantFloor: the override must point at End turn.
  const granted = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) });
  await svc.startRecording({ actor: B, groupId: gid, turnId: granted.turnId, sessionId: "b1" });
  ok("granting the floor consumes the speaker's hand", who(await handRows(A)) === "");
  ok(
    "the speaker cannot be removed from a queue they already left",
    await expectStatus(() => svc.lowerHandOf({ actor: admin, groupId: gid, userId: String(B._id) }), 400)
  );

  // Clearing the queue must NEVER end the current turn.
  await svc.raiseHand({ actor: A, groupId: gid });
  await svc.raiseHand({ actor: C, groupId: gid });
  const cleared = await svc.clearHands({ actor: admin, groupId: gid });
  ok("a group admin clears the whole queue", cleared.removed === 2);
  ok("the queue is empty afterwards", (await handRows(A)).length === 0);
  const detailAfterClear = await svc.getGroup({ actor: A, groupId: gid });
  ok(
    "clearing the queue does not end the current turn",
    detailAfterClear.floor.speakerId === String(B._id) && detailAfterClear.floor.state === "recording"
  );
  ok("clearing an empty queue is a safe no-op", (await svc.clearHands({ actor: admin, groupId: gid })).removed === 0);

  // A group admin (not a system admin) may also override; a system admin who is not
  // a member may too (they may observe any room).
  await svc.assignGroupAdmin({ actor: admin, groupId: gid, userId: String(A._id), on: true });
  await svc.raiseHand({ actor: C, groupId: gid });
  ok(
    "an assigned group admin can remove another member's hand",
    (await svc.lowerHandOf({ actor: A, groupId: gid, userId: String(C._id) })).removed === true
  );
  await svc.raiseHand({ actor: C, groupId: gid });
  const observer = await mkUser({ role: "admin", language: "en", displayName: "AdminB" });
  ok("a non-member system admin can clear the queue", (await svc.clearHands({ actor: observer, groupId: gid })).removed === 1);

  // ======= B. PER-TURN DURATION CAP ========================================
  await svc.interruptTurn({ actor: B, groupId: gid, turnId: granted.turnId });

  // 1. Default: the cap is OFF, so only the lease governs a turn.
  ok("a new group has the cap off", (await svc.getGroup({ actor: A, groupId: gid })).group.turnLimitMs === 0);
  let f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  let started = await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a1" });
  ok("with the cap off no deadline is put on the floor", started.floor.turnDeadlineAt === null);
  ok("...nor on the turn", started.turn.turnDeadlineAt === null);
  const accepted = await svc.snapshot({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a1", revision: 1, originalText: "still allowed" });
  ok("an uncapped turn accepts content", accepted.outcome === "accepted");
  advance(10 * 60 * 1000);
  const lateCap = await svc.getGroup({ actor: A, groupId: gid });
  ok("an uncapped turn is never given a deadline, even long after it started", lateCap.floor.turnDeadlineAt === null);
  ok("the sweep releases it as a LEASE expiry (not a cap)", (await svc.recoverStale({ groupId: gid })) === 1);
  ok("...and no time_limit release is emitted", floorEmits("time_limit").length === 0);

  // 2. Setting the cap is group-admin work, clamped, and broadcast.
  ok("a plain member cannot set the cap", await expectStatus(() => svc.setTurnLimit({ actor: B, groupId: gid, turnLimitMs: 300000 }), 403));
  ok("a nonsense cap is rejected", await expectStatus(() => svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: -5 }), 400));
  const limitEvents = floorEmits("turn_limit").length;
  ok("a group admin sets the cap", (await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 60000 })).turnLimitMs === 60000);
  ok("the room exposes the cap", (await svc.getGroup({ actor: B, groupId: gid })).group.turnLimitMs === 60000);
  ok("the change is broadcast to the room", floorEmits("turn_limit").length === limitEvents + 1);
  ok("a too-short cap is clamped to the minimum", (await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 1000 })).turnLimitMs === TURN_LIMIT_MIN_MS);
  ok("a too-long cap is clamped to the maximum", (await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 999999999 })).turnLimitMs === TURN_LIMIT_MAX_MS);
  ok("the cap can be switched off", (await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 0 })).turnLimitMs === 0);
  await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 60000 });

  // 3. A grant carries no deadline; recording fixes it once.
  const capStart = clock;
  f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  ok("granting the floor does not start the clock", f.turnDeadlineAt === null);
  started = await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a2" });
  ok("recording records deadline = start + cap", new Date(started.floor.turnDeadlineAt).getTime() === capStart + 60000);
  ok(
    "the turn records the same deadline plus its start time",
    new Date(started.turn.turnDeadlineAt).getTime() === capStart + 60000 && Boolean(started.turn.startedAt)
  );
  advance(20000);
  const hb = await svc.heartbeat({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a2" });
  ok("a heartbeat before the deadline renews the lease", new Date(hb.leaseExpiresAt).getTime() === clock + 15000);
  const midDetail = await svc.getGroup({ actor: B, groupId: gid });
  ok("...but never extends the turn deadline", new Date(midDetail.floor.turnDeadlineAt).getTime() === capStart + 60000);
  ok("readers receive the deadline for their countdown", midDetail.floor.state === "recording" && Boolean(midDetail.floor.turnDeadlineAt));
  const midSnap = await svc.snapshot({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a2", revision: 1, originalText: "inside the cap" });
  ok("content inside the cap is accepted", midSnap.outcome === "accepted");

  // 4. Past the deadline: the transcript write is refused and the turn is released.
  advance(45000);
  ok(
    "a snapshot after the deadline is refused",
    await expectStatus(() => svc.snapshot({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a2", revision: 2, originalText: "AFTER the cap" }), 409)
  );
  const releasedFloor = await svc.getGroup({ actor: B, groupId: gid });
  ok("the over-time turn is released", releasedFloor.floor.speakerId === null && releasedFloor.floor.state === "ended");
  ok("...so the floor is free for the next speaker", releasedFloor.floor.turnId === null);
  const cappedTurn = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("it is finalized with reason time_limit", cappedTurn.state === "final" && cappedTurn.finalizeReason === "time_limit");
  ok("no post-deadline content was ever written", cappedTurn.transcript.originalText === "inside the cap");
  ok(
    "the accepted content is translated in final mode",
    translateCalls.some((c) => c.mode === "final" && c.text === "inside the cap" && c.tgt === "bn")
  );
  ok("the release is broadcast as time_limit", floorEmits("time_limit").length === 1);

  // 5. An idle-but-heartbeating speaker is released all the same.
  f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a3" });
  advance(40000);
  await svc.heartbeat({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a3" });
  advance(25000);
  ok(
    "a heartbeat after the deadline is refused",
    await expectStatus(() => svc.heartbeat({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a3" }), 409)
  );
  const idleTurn = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("a silent speaker is still released by the cap", idleTurn.state === "final" && idleTurn.finalizeReason === "time_limit");

  // 6. The sweep catches a capped turn whose LEASE is still valid (heartbeating).
  f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  started = await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a4" });
  const deadline4 = new Date(started.floor.turnDeadlineAt).getTime();
  advance(50000);
  await svc.heartbeat({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a4" });
  ok("a sweep releases a capped turn whose lease is still valid", (await svc.recoverStale({ groupId: gid, nowMs: deadline4 + 1 })) === 1);
  const sweptTurn = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("...as a time_limit release, not a lease expiry", sweptTurn.finalizeReason === "time_limit");
  ok("a second sweep is idempotent", (await svc.recoverStale({ groupId: gid, nowMs: deadline4 + 2 })) === 0);

  // 7. An over-time speaker never blocks the moderator.
  f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a5" });
  advance(61000);
  const next = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(B._id) });
  ok("the moderator can seat the next speaker while someone is over time", next.speakerId === String(B._id) && next.state === "granted");
  const prevTurn = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("...because the over-time turn was ended first", prevTurn.state === "final" && prevTurn.finalizeReason === "time_limit");

  // 8. Opening the room heals an over-time turn too.
  await svc.startRecording({ actor: B, groupId: gid, turnId: next.turnId, sessionId: "b5" });
  advance(61000);
  const reopened = await svc.getGroup({ actor: C, groupId: gid });
  ok("opening the room releases an over-time turn", reopened.floor.state === "ended" && reopened.floor.speakerId === null);

  // 9. Switching the cap off mid-turn clears the RUNNING deadline.
  f = await svc.grantFloor({ actor: admin, groupId: gid, userId: String(A._id) });
  started = await svc.startRecording({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a6" });
  const deadline6 = new Date(started.floor.turnDeadlineAt).getTime();
  ok("the cap can be switched off mid-turn", (await svc.setTurnLimit({ actor: admin, groupId: gid, turnLimitMs: 0 })).turnLimitMs === 0);
  const afterOff = await svc.getGroup({ actor: B, groupId: gid });
  ok("...and the running deadline disappears immediately", afterOff.floor.turnDeadlineAt === null);
  advance(50000);
  await svc.heartbeat({ actor: A, groupId: gid, turnId: f.turnId, sessionId: "a6" });
  ok("...so the turn is no longer released at the old deadline", (await svc.recoverStale({ groupId: gid, nowMs: deadline6 + 1 })) === 0);
  const stillLive = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("...and it is still recording", stillLive.state === "recording");
  await svc.endTurn({ actor: admin, groupId: gid, turnId: f.turnId });
  const endedEarly = (await svc.listTurns({ actor: B, groupId: gid })).find((t) => t.turnId === f.turnId);
  ok("a moderator can still end a turn early", endedEarly.state === "final");

  // ======= C. PURE COUNTDOWN HELPERS =======================================
  const deadlineIso = new Date(clock + 45000).toISOString();
  const ticking = turnCountdown({ floor: { state: "recording", turnDeadlineAt: deadlineIso }, nowMs: clock });
  ok("a recording with a deadline reports a countdown", ticking.active === true && ticking.label === "0:45");
  ok("...with the exact remaining time", ticking.remainingMs === 45000);
  ok("...and it is not urgent yet", ticking.warning === false && ticking.expired === false);
  const nearEnd = turnCountdown({ floor: { state: "recording", turnDeadlineAt: deadlineIso }, nowMs: clock + 45000 - TURN_WARN_MS });
  ok("the last 30 s are flagged as urgent", nearEnd.warning === true && nearEnd.expired === false);
  const over = turnCountdown({ floor: { state: "recording", turnDeadlineAt: deadlineIso }, nowMs: clock + 46000 });
  ok("a passed deadline reports expired with no negative time", over.expired === true && over.remainingMs === 0 && over.label === "0:00");
  ok("a granted (not yet started) floor has no countdown", turnCountdown({ floor: { state: "granted", turnDeadlineAt: deadlineIso } }).active === false);
  ok("a cap-off recording has no countdown", turnCountdown({ floor: { state: "recording", turnDeadlineAt: null } }).active === false);
  ok("no floor at all has no countdown", turnCountdown({ floor: null }).active === false);
  ok("a malformed deadline never renders a countdown", turnCountdown({ floor: { state: "recording", turnDeadlineAt: "nope" } }).active === false);
  ok("formatRemaining pads correctly", formatRemaining(60000) === "1:00" && formatRemaining(5000) === "0:05" && formatRemaining(0) === "0:00");
  ok("formatRemaining never goes negative", formatRemaining(-5000) === "0:00");
  ok("the selector offers off plus whole minutes", TURN_LIMIT_CHOICES_MS[0] === 0 && TURN_LIMIT_CHOICES_MS.includes(300000));
  ok("cap labels are human readable", turnLimitLabel(0) === "No limit" && turnLimitLabel(300000) === "5 min" && turnLimitLabel(1800000) === "30 min");

  report("groups.overrides (mocked)");
};

main();
