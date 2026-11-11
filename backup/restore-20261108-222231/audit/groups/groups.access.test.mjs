// Group access authorization (MOCKED). System admins manage WITHOUT membership;
// ordinary nonmembers stay blocked; group-admin stays distinct from system-admin;
// and the speaking floor is never bypassed by admin status.
import { mk, ok, report } from "./harness.mjs";

const main = async () => {
  const { svc, db, mkUser, asAdmin, expectStatus } = mk();
  const adminA = await asAdmin(); // creates the group (becomes its group admin)
  const adminB = await mkUser({ role: "admin", displayName: "AdminB" }); // system admin, NOT a member
  const reader = await mkUser({ role: "reader", displayName: "Reader", language: "en" });

  const group = await svc.createGroup({ actor: adminA, name: "Managed", rules: "R" });
  const gid = group._id;

  // --- a system admin who is NOT a member can open + manage ------------------
  const detail = await svc.getGroup({ actor: adminB, groupId: gid });
  ok("non-member system admin can open the group", detail.group?.name === "Managed");
  ok("opening does NOT grant membership", detail.group?.membership === null);

  ok("admin can list members", Array.isArray(await svc.listMembers({ actor: adminB, groupId: gid })));
  ok("admin can read history (turns)", Array.isArray(await svc.listTurns({ actor: adminB, groupId: gid })));
  ok("admin can read join requests", Array.isArray(await svc.listJoinRequests({ actor: adminB, groupId: gid })));
  ok(
    "admin can generate a history language",
    (await svc.generateHistoryLanguage({ actor: adminB, groupId: gid, language: "bn" })).language === "bn"
  );

  const memberRows = await db.collection("group_members").find({ groupId: group._id, userId: adminB._id }).toArray();
  ok("no membership record was inserted for the admin (no workaround)", memberRows.length === 0);

  // --- manage the join request + role ---------------------------------------
  await svc.requestJoin({ actor: reader, groupId: gid });
  const req = (await svc.listJoinRequests({ actor: adminB, groupId: gid })).find((r) => r.userId === String(reader._id));
  ok("admin sees the pending request", Boolean(req));
  ok(
    "admin can approve the request",
    (await svc.decideJoinRequest({ actor: adminB, groupId: gid, requestId: req._id, approve: true })).state === "approved"
  );
  ok(
    "admin can assign group-admin",
    (await svc.assignGroupAdmin({ actor: adminB, groupId: gid, userId: String(reader._id), on: true })).role === "groupAdmin"
  );

  // `reader` is now a GROUP admin but NOT a system admin — test the boundary.
  const req2User = await mkUser({ role: "reader", displayName: "Req2" });
  await svc.requestJoin({ actor: req2User, groupId: gid });
  const req2 = (await svc.listJoinRequests({ actor: adminB, groupId: gid })).find((r) => r.userId === String(req2User._id));
  ok(
    "a group admin CANNOT approve join requests (system-admin only)",
    await expectStatus(() => svc.decideJoinRequest({ actor: reader, groupId: gid, requestId: req2._id, approve: true }), 403)
  );
  await svc.decideJoinRequest({ actor: adminB, groupId: gid, requestId: req2._id, approve: true });
  ok(
    "a group admin CANNOT assign group-admin",
    await expectStatus(() => svc.assignGroupAdmin({ actor: reader, groupId: gid, userId: String(req2User._id), on: true }), 403)
  );
  ok(
    "a group admin CAN moderate the floor (grant)",
    (await svc.grantFloor({ actor: reader, groupId: gid, userId: String(req2User._id) })).state === "granted"
  );

  // --- participation policy vs the speaking floor ---------------------------
  // A system admin may PARTICIPATE without a membership document (hands, queue),
  // but still needs the floor and an explicit start before any microphone.
  ok(
    "a non-member system admin CAN raise a hand (participation policy)",
    (await svc.raiseHand({ actor: adminB, groupId: gid })).raised === true
  );
  ok(
    "the floor is still required: the admin cannot start recording without it",
    await expectStatus(() => svc.startRecording({ actor: adminB, groupId: gid, turnId: 999, sessionId: "s" }), 403)
  );

  // --- ordinary nonmembers remain blocked -----------------------------------
  const outsider = await mkUser({ role: "reader", displayName: "Outsider" });
  ok("nonmember cannot open the group", await expectStatus(() => svc.getGroup({ actor: outsider, groupId: gid }), 403));
  ok("nonmember cannot read history", await expectStatus(() => svc.listTurns({ actor: outsider, groupId: gid }), 403));
  ok("nonmember cannot list members", await expectStatus(() => svc.listMembers({ actor: outsider, groupId: gid }), 403));
  ok("nonmember cannot read join requests", await expectStatus(() => svc.listJoinRequests({ actor: outsider, groupId: gid }), 403));
  ok(
    "nonmember cannot generate history language",
    await expectStatus(() => svc.generateHistoryLanguage({ actor: outsider, groupId: gid, language: "bn" }), 403)
  );

  // --- idempotent requests, no duplication ----------------------------------
  const dupe = await mkUser({ role: "reader", displayName: "Dupe" });
  const first = await svc.requestJoin({ actor: dupe, groupId: gid });
  const second = await svc.requestJoin({ actor: dupe, groupId: gid });
  ok("a repeat request stays pending (idempotent)", first.state === "pending" && second.state === "pending");
  const counted = await db.collection("group_join_requests").countDocuments({ groupId: group._id, userId: dupe._id });
  ok("a repeat request does not duplicate the record", counted === 1);

  report("groups.access (mocked)");
};

main();
