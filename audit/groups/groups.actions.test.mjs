// Group action helpers (pure client logic; NO DOM/network). These encode the
// exact decisions useGroups + the group UI make, so the bugs stay fixed.
import {
  resolveGroupId,
  canOpenGroup,
  beginRequest,
  endRequest,
  applyJoinRequested,
  rateLimitNotice,
} from "../../src/lib/client/groupActions.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// 1. Request from a discovery card with NO selected group must target the card.
ok("no selected group -> request targets the clicked group", resolveGroupId({ _id: "B" }, "") === "B");

// 2. Clicking group B while group A is selected must request B (not A).
ok("clicked B while A selected -> requests B", resolveGroupId({ _id: "B" }, "A") === "B");

// Fallbacks: only when no group was passed.
ok("no group passed -> falls back to the selected id", resolveGroupId(null, "A") === "A");
ok("nothing passed -> empty id (caller shows an actionable error)", resolveGroupId(null, "") === "");

// canOpenGroup: members + system admins can open; ordinary nonmembers cannot.
ok("a member can open", canOpenGroup({ membership: "member", isSystemAdmin: false }) === true);
ok("a group admin can open", canOpenGroup({ membership: "groupAdmin", isSystemAdmin: false }) === true);
ok("a SYSTEM ADMIN can open without membership", canOpenGroup({ membership: null, isSystemAdmin: true }) === true);
ok("an ordinary nonmember cannot open", canOpenGroup({ membership: null, isSystemAdmin: false }) === false);
ok("undefined input cannot open", canOpenGroup() === false);

// beginRequest / endRequest: per-group in-flight registry (duplicate guard).
ok("first request for a group is allowed", JSON.stringify(beginRequest([], "B")) === JSON.stringify(["B"]));
ok("a duplicate in-flight request is blocked (null)", beginRequest(["B"], "B") === null);
ok("a different group is still allowed", JSON.stringify(beginRequest(["B"], "C")) === JSON.stringify(["B", "C"]));
ok("empty id is never started", beginRequest([], "") === null);
ok("endRequest removes only the finished group", JSON.stringify(endRequest(["B", "C"], "B")) === JSON.stringify(["C"]));

// applyJoinRequested: optimistic Pending on the RIGHT card only, and idempotent.
{
  const before = [
    { _id: "A", joinRequestStatus: null },
    { _id: "B", joinRequestStatus: null },
  ];
  const after = applyJoinRequested(before, "B");
  ok("optimistic update marks the clicked group Pending", after.find((g) => g._id === "B").joinRequestStatus === "pending");
  ok("optimistic update leaves other groups untouched", after.find((g) => g._id === "A").joinRequestStatus === null);
  const again = applyJoinRequested(after, "B");
  ok("optimistic update is idempotent", again.find((g) => g._id === "B").joinRequestStatus === "pending");
  ok("optimistic update does not mutate the input", before.find((g) => g._id === "B").joinRequestStatus === null);
}

// rateLimitNotice: a 429 must tell the user HOW LONG to wait; without timing info the
// caller falls back to the server's own wording instead of inventing a countdown.
ok(
  "a cooldown is stated in whole seconds, rounded up",
  rateLimitNotice({ retryAfterMs: 41500, action: "join attempts" }) === "Too many join attempts. Try again in 42s."
);
ok("a sub-second cooldown never says 0s", rateLimitNotice({ retryAfterMs: 120, action: "join attempts" }).endsWith("in 1s."));
ok(
  "no timing -> no invented countdown (server message wins)",
  rateLimitNotice({}) === "" && rateLimitNotice({ retryAfterMs: 0 }) === "" && rateLimitNotice({ retryAfterMs: null }) === ""
);
ok("the default wording stays generic for other actions", rateLimitNotice({ retryAfterMs: 5000 }) === "Too many requests. Try again in 5s.");

console.log(out.join("\n"));
console.log(`SUMMARY groups.actions: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
