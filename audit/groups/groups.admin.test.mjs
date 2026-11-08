// Existing system-admin recognition + group-admin boundaries (MOCKED).
// Verifies the client-facing role shapes AND the server-authoritative checks.
import { mk, ok, report } from "./harness.mjs";
import { isSystemAdminUser } from "../../src/lib/client/roles.js";
import { isSystemAdmin, SYSTEM_ADMIN_ROLE } from "../../src/lib/server/roles.js";

const approve = async (svc, admin, groupId, user) => {
  const reqs = await svc.listJoinRequests({ actor: admin, groupId });
  const r = reqs.find((x) => x.userId === String(user._id));
  return svc.decideJoinRequest({ actor: admin, groupId, requestId: r._id, approve: true });
};

const main = async () => {
  // ---- client role shapes (the ACTUAL auth user object) --------------------
  ok("user.role === 'admin' is recognized", isSystemAdminUser({ role: "admin" }) === true);
  ok("user.dbUser.role === 'admin' is recognized (profile shape)", isSystemAdminUser({ dbUser: { role: "admin" } }) === true);
  ok(
    "reads user.role first when both shapes are present",
    isSystemAdminUser({ role: "admin", dbUser: { role: "reader" } }) === true
  );
  ok("a plain reader is NOT an admin", isSystemAdminUser({ role: "reader", dbUser: { role: "reader" } }) === false);
  ok("a missing profile never hides an admin (role-only)", isSystemAdminUser({ role: "admin", dbUser: null }) === true);
  ok("null/empty users are not admins", isSystemAdminUser(null) === false && isSystemAdminUser({}) === false);
  ok("SystemAdMIN_ROLE constant is 'admin'", SYSTEM_ADMIN_ROLE === "admin");

  // ---- server-authoritative checks -----------------------------------------
  ok("server recognizes users.role === 'admin'", isSystemAdmin({ role: "admin" }) === true);
  ok("server rejects a reader", isSystemAdmin({ role: "reader" }) === false);
  ok("server rejects a client-supplied flag (no isAdmin shortcut)", isSystemAdmin({ role: "reader", isAdmin: true }) === false);
  ok("server rejects empty/null actors", isSystemAdmin({}) === false && isSystemAdmin(null) === false);

  // ---- service: only a system admin may create / approve / manage ----------
  const { svc, mkUser, asAdmin, expectStatus } = mk();
  const admin = await asAdmin();
  const A = await mkUser({ language: "en", displayName: "A" });
  const B = await mkUser({ language: "bn", displayName: "B" });

  ok("a reader cannot create a group", await expectStatus(() => svc.createGroup({ actor: A, name: "N", rules: "R" }), 403));

  const group = await svc.createGroup({ actor: admin, name: "Admins", rules: "R" });
  const gid = group._id;
  ok("the existing system admin can create a group", Boolean(group._id));

  // A system admin who is NOT a member can still open + manage the group.
  const detail = await svc.getGroup({ actor: admin, groupId: gid });
  ok("a non-member system admin can open/manage the group", detail.group?.name === "Admins");

  // Join request must be approved by the admin; a non-admin cannot approve.
  await svc.requestJoin({ actor: A, groupId: gid });
  const reqs = await svc.listJoinRequests({ actor: admin, groupId: gid });
  const reqA = reqs.find((x) => x.userId === String(A._id));
  ok("a reader cannot list/decide join requests", await expectStatus(() => svc.listJoinRequests({ actor: A, groupId: gid }), 403));
  ok(
    "a reader cannot approve a join request",
    await expectStatus(() => svc.decideJoinRequest({ actor: B, groupId: gid, requestId: reqA._id, approve: true }), 403)
  );
  const decided = await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: reqA._id, approve: true });
  ok("the system admin can approve the join request", decided.state === "approved");

  // Group-admin assignment is a SYSTEM-admin capability (distinct from group admin).
  await svc.requestJoin({ actor: B, groupId: gid });
  await approve(svc, admin, gid, B);
  const assigned = await svc.assignGroupAdmin({ actor: admin, groupId: gid, userId: String(B._id), on: true });
  ok("the system admin can grant group-admin", assigned.role === "groupAdmin");

  const C = await mkUser({ language: "hi", displayName: "C" });
  await svc.requestJoin({ actor: C, groupId: gid });
  const reqC = (await svc.listJoinRequests({ actor: admin, groupId: gid })).find((x) => x.userId === String(C._id));
  ok(
    "a group admin CANNOT approve join requests (system-admin only)",
    await expectStatus(() => svc.decideJoinRequest({ actor: B, groupId: gid, requestId: reqC._id, approve: true }), 403)
  );
  ok(
    "a group admin CANNOT grant group-admin (system-admin only)",
    await expectStatus(() => svc.assignGroupAdmin({ actor: B, groupId: gid, userId: String(C._id), on: true }), 403)
  );
  ok(
    "the system admin can still approve the join request",
    (await svc.decideJoinRequest({ actor: admin, groupId: gid, requestId: reqC._id, approve: true })).state === "approved"
  );

  // A group admin DOES moderate the floor (a group-management capability).
  const floor = await svc.grantFloor({ actor: B, groupId: gid, userId: String(A._id) });
  ok("a group admin CAN moderate the floor (grant)", floor.state === "granted");

  report("groups.admin (mocked)");
};

main();

