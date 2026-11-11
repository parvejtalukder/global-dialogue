// Group participation + ID normalization (MOCKED db/translate/io).
//
// The mock db stringifies ids, so it CANNOT catch the original defect on its own.
// This suite therefore ALSO asserts the generated QUERY uses ObjectIds (the
// supported schema), which is exactly what failed in real MongoDB when a string
// groupId from the URL was compared against an ObjectId field.
import { ObjectId } from "mongodb";
import { mk, ok, report } from "./harness.mjs";

const join = async (svc, admin, groupId, user) => {
  await svc.requestJoin({ actor: user, groupId });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  await svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

// Record every group_members filter the service issues.
const spyMembershipFilters = (db) => {
  const seen = [];
  const orig = db.collection.bind(db);
  db.collection = (name) => {
    const coll = orig(name);
    if (name !== "group_members") return coll;
    const origFindOne = coll.findOne.bind(coll);
    coll.findOne = async (filter) => {
      seen.push(filter);
      return origFindOne(filter);
    };
    return coll;
  };
  return seen;
};

const main = async () => {
  const { svc, db, mkUser, asAdmin, expectStatus } = mk();
  const adminA = await asAdmin(); // creates the group (group admin, IS a member)
  const adminB = await mkUser({ role: "admin", displayName: "AdminB" }); // system admin, NOT a member
  const member = await mkUser({ language: "en", displayName: "Member" });
  const outsider = await mkUser({ role: "reader", displayName: "Outsider" });

  const group = await svc.createGroup({ actor: adminA, name: "Participate", rules: "R" });
  const gid = group._id; // STRING, exactly as the route passes it
  await join(svc, adminA, gid, member);

  const filters = spyMembershipFilters(db);

  // ---- 1. ORDINARY MEMBER: the reported failure ---------------------------
  const detail = await svc.getGroup({ actor: member, groupId: gid });
  ok("header/detail reports the ordinary user as a member", detail.group?.membership === "member");

  const raised = await svc.raiseHand({ actor: member, groupId: gid });
  ok("the SAME user CAN raise a hand (header and action agree)", raised.raised === true);
  const queue = await svc.listHands({ actor: member, groupId: gid });
  ok("the member appears in the hand queue", queue.some((h) => h.userId === String(member._id)));
  ok("the member can lower the hand", (await svc.lowerHand({ actor: member, groupId: gid })).lowered === true);

  // ---- 2. ID normalization (the actual root cause) ------------------------
  ok(
    "membership queries normalize groupId to an ObjectId",
    filters.length > 0 && filters.every((f) => f.groupId instanceof ObjectId)
  );
  ok(
    "membership queries normalize userId to an ObjectId",
    filters.every((f) => f.userId instanceof ObjectId)
  );

  // ---- 3. SYSTEM ADMIN without a membership document ----------------------
  const adminDetail = await svc.getGroup({ actor: adminB, groupId: gid });
  ok("detail reports the non-member admin without a membership", adminDetail.group?.membership === null);
  ok(
    "a non-member system admin CAN raise a hand",
    (await svc.raiseHand({ actor: adminB, groupId: gid })).raised === true
  );
  ok(
    "the non-member admin appears in the queue",
    (await svc.listHands({ actor: adminB, groupId: gid })).some((h) => h.userId === String(adminB._id))
  );

  // ---- 4. The floor still governs speaking for EVERYONE -------------------
  ok(
    "a member holding no floor CANNOT start recording",
    await expectStatus(() => svc.startRecording({ actor: member, groupId: gid, turnId: 1, sessionId: "s" }), 403)
  );
  const grant = await svc.grantFloor({ actor: adminA, groupId: gid, userId: String(adminB._id) });
  ok("a group admin can grant the floor to a non-member system admin", grant.state === "granted");
  const rec = await svc.startRecording({ actor: adminB, groupId: gid, turnId: grant.turnId, sessionId: "sB" });
  ok("the admin must EXPLICITLY start recording (mic off until then)", rec.turn?.state === "recording");
  ok(
    "the admin's snapshot is accepted while holding the floor",
    (await svc.snapshot({ actor: adminB, groupId: gid, turnId: grant.turnId, sessionId: "sB", revision: 1, originalText: "hi" }))
      .outcome === "accepted"
  );
  ok(
    "the admin heartbeat works while holding the floor",
    Boolean(await svc.heartbeat({ actor: adminB, groupId: gid, turnId: grant.turnId, sessionId: "sB" }))
  );
  ok(
    "the admin can finalize",
    (
      await svc.finalizeTurn({
        actor: adminB,
        groupId: gid,
        turnId: grant.turnId,
        sessionId: "sB",
        revision: 2,
        originalText: "hi there",
      })
    ).turn?.state === "final"
  );

  // ---- 5. Rejections ------------------------------------------------------
  ok(
    "an ordinary NONMEMBER cannot raise a hand",
    await expectStatus(() => svc.raiseHand({ actor: outsider, groupId: gid }), 403)
  );
  ok(
    "a WRONG group id is rejected (no cross-group leak)",
    await expectStatus(() => svc.raiseHand({ actor: member, groupId: new ObjectId().toString() }), 403)
  );

  // Removed member: membership deleted -> no longer a participant.
  const removedUser = await mkUser({ role: "reader", displayName: "Removed" });
  await join(svc, adminA, gid, removedUser);
  ok(
    "the user can raise a hand while still a member",
    (await svc.raiseHand({ actor: removedUser, groupId: gid })).raised === true
  );
  await svc.removeMember({ actor: adminA, groupId: gid, userId: String(removedUser._id) });
  ok(
    "a REMOVED member can no longer raise a hand",
    await expectStatus(() => svc.raiseHand({ actor: removedUser, groupId: gid }), 403)
  );

  // ---- 6. Membership-specific actions are unchanged -----------------------
  ok(
    "an ordinary nonmember still cannot LEAVE (membership-only action)",
    await expectStatus(() => svc.leaveGroup({ actor: outsider, groupId: gid }), 403)
  );
  ok("a member CAN leave", (await svc.leaveGroup({ actor: member, groupId: gid })).left === true);

  // ---- 7. No membership was invented to hide the defect -------------------
  ok(
    "no membership document was auto-created for the admin",
    db.collection("group_members").docs.every((m) => String(m.userId) !== String(adminB._id))
  );

  report("groups.participation (mocked)");
};

main();

