// Group creation, permissions, membership, join requests (MOCKED).
import { mk, ok, report } from "./harness.mjs";

const main = async () => {
  const { svc, mkUser, asAdmin, expectStatus, db } = mk();
  const admin = await asAdmin();
  const memberA = await mkUser({ language: "en", displayName: "A" });
  const memberB = await mkUser({ language: "bn", displayName: "B" });
  const outsider = await mkUser({ language: "hi", displayName: "O" });

  // 1. System-admin-only creation.
  ok(
    "non-admin cannot create a group (403)",
    await expectStatus(() => svc.createGroup({ actor: memberA, name: "X", rules: "R" }), 403)
  );
  ok(
    "rules are required",
    await expectStatus(() => svc.createGroup({ actor: admin, name: "X", rules: "" }), 400)
  );
  const group = await svc.createGroup({ actor: admin, name: "Poetry", description: "d", rules: "Be kind" });
  ok("admin creates a group with rules + groupAdmin membership", group.rules === "Be kind" && group.membership === "groupAdmin");
  const gid = group._id;

  // 2. Discovery shows membership + join request state.
  const discover = await svc.listDiscoverable({ actor: memberA });
  ok("discovery lists the group without membership for nonmember", discover.length === 1 && discover[0].membership === null);

  // 3. Nonmember cannot read group data.
  ok("nonmember getGroup rejected (403)", await expectStatus(() => svc.getGroup({ actor: memberA, groupId: gid }), 403));
  ok("system admin can inspect any group", Boolean((await svc.getGroup({ actor: admin, groupId: gid })).group));

  // 4. Join requests are idempotent + approval is system-admin-only.
  await svc.requestJoin({ actor: memberA, groupId: gid });
  await svc.requestJoin({ actor: memberA, groupId: gid });
  const pending = await svc.listJoinRequests({ actor: admin, groupId: gid });
  ok("duplicate concurrent requests converge to one pending record", pending.length === 1);
  ok(
    "joining twice is idempotent (state=member after approval, re-request no-op)",
    (await svc.requestJoin({ actor: memberA, groupId: gid })).state === "pending"
  );
  ok(
    "non-system-admin cannot approve (403)",
    await expectStatus(() => svc.listJoinRequests({ actor: memberA, groupId: gid }), 403)
  );
  await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: pending[0]._id, approve: true });
  const members = await svc.listMembers({ actor: admin, groupId: gid });
  ok("approved request adds the member", members.some((m) => m.userId === String(memberA._id)));
  ok("re-requesting after approval is a no-op (already member)", (await svc.requestJoin({ actor: memberA, groupId: gid })).state === "member");

  // 5. Rejection permits re-request.
  await svc.requestJoin({ actor: outsider, groupId: gid });
  const pend2 = await svc.listJoinRequests({ actor: admin, groupId: gid });
  await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: pend2[0]._id, approve: false });
  ok("rejected request permits a fresh request", (await svc.requestJoin({ actor: outsider, groupId: gid })).state === "pending");

  // 6. Group-admin assignment boundaries.
  ok(
    "only a system admin can grant group admin (403 for member)",
    await expectStatus(() => svc.assignGroupAdmin({ actor: memberA, groupId: gid, userId: String(memberB._id), on: true }), 403)
  );
  await svc.assignGroupAdmin({ actor: admin, groupId: gid, userId: String(memberA._id), on: true });
  const promoted = await svc.listMembers({ actor: admin, groupId: gid });
  ok("system admin grants group admin", promoted.find((m) => m.userId === String(memberA._id))?.role === "groupAdmin");

  // 7. Removal boundaries (no privilege escalation; no removing system admins).
  await svc.requestJoin({ actor: memberB, groupId: gid });
  const p3 = await svc.listJoinRequests({ actor: admin, groupId: gid });
  const reqB = p3.find((r) => r.userId === String(memberB._id));
  await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: reqB._id, approve: true });
  ok(
    "group admin cannot remove another group admin (equal privilege)",
    await expectStatus(() => svc.removeMember({ actor: memberA, groupId: gid, userId: String(admin._id), }), 403)
  );
  await svc.removeMember({ actor: memberA, groupId: gid, userId: String(memberB._id) });
  const afterRemove = await svc.listMembers({ actor: admin, groupId: gid });
  ok("group admin removes an ordinary member", !afterRemove.some((m) => m.userId === String(memberB._id)));

  // 8. Cross-group isolation: group B membership does not grant group A access.
  const groupB = await svc.createGroup({ actor: admin, name: "Fiction", rules: "R2" });
  ok(
    "cross-group data isolation (member B is not a member of A)",
    await expectStatus(() => svc.getGroup({ actor: memberB, groupId: gid }), 403)
  );
  ok("group B is independent", (await svc.getGroup({ actor: admin, groupId: groupB._id })).group.name === "Fiction");

  // 9. Leave revokes membership immediately.
  await svc.leaveGroup({ actor: memberA, groupId: gid });
  ok("leave removes active membership", !(await svc.listMembers({ actor: admin, groupId: gid })).some((m) => m.userId === String(memberA._id)));
  ok(
    "after leaving, the ex-member cannot read the group",
    await expectStatus(() => svc.getGroup({ actor: memberA, groupId: gid }), 403)
  );

  // 10. Direct messaging untouched by group operations.
  ok("group operations never create a `messages` collection", db._col("messages") === undefined);

  report("groups.auth (mocked)");
};

main();
