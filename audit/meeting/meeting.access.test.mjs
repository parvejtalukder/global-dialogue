// ACCESS CONTROL for group video meetings.
//
// The requirement under test: meetings are enabled ONLY for the canonical default
// "Global Dialogue" group; every other group is refused with a controlled 403, and the
// refusal happens BEFORE any token is minted or membership is even looked up.
import assert from "node:assert/strict";
import test from "node:test";

import { ApiError } from "../../src/lib/server/http.js";
import { DEFAULT_GROUP_ONLY_MESSAGE } from "../../src/lib/server/defaultGroup.js";
import { ACTOR, DEFAULT_ID, OTHER_ID, makeService } from "./helpers/fakeMeetingEnv.mjs";

test("every meeting operation refuses a NON-default group with the controlled 403", async () => {
  const { service, calls } = makeService();
  const otherGroup = String(OTHER_ID);

  const operations = [
    ["getMeeting", () => service.getMeeting({ actor: ACTOR, groupId: otherGroup })],
    ["issueMeetingToken", () => service.issueMeetingToken({ actor: ACTOR, groupId: otherGroup })],
    ["endMeeting", () => service.endMeeting({ actor: ACTOR, groupId: otherGroup })],
  ];

  for (const [name, run] of operations) {
    await assert.rejects(run, (error) => {
      assert.ok(error instanceof ApiError, `${name} must throw an ApiError`);
      assert.equal(error.status, 403, `${name} must answer 403`);
      assert.equal(error.message, DEFAULT_GROUP_ONLY_MESSAGE, `${name} must use the documented message`);
      return true;
    });
  }

  // The gate is FIRST: nothing was minted, deleted or membership-checked.
  assert.equal(calls.token, 0, "no token may be minted for a non-default group");
  assert.equal(calls.participation, 0, "membership is not even looked up");
  assert.equal(calls.deleted, null, "no SFU room may be deleted");
});

test("a database with NO default group refuses every meeting operation", async () => {
  const { service, calls } = makeService({ defaultId: null });
  for (const run of [
    () => service.getMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
    () => service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
    () => service.endMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
  ]) {
    await assert.rejects(run, (error) => error.status === 403 && /Global Dialogue/.test(error.message));
  }
  assert.equal(calls.token, 0);
});

test("a missing groupId is a 400, not a 403", async () => {
  const { service } = makeService();
  await assert.rejects(
    service.getMeeting({ actor: ACTOR, groupId: "" }),
    (error) => error.status === 400
  );
});

test("a NON-member of the default group is refused by the shared membership guard", async () => {
  const { service, calls } = makeService({ membership: null });
  await assert.rejects(
    service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
    (error) => error.status === 403 && error.message === "You are not a member of this group."
  );
  assert.equal(calls.token, 0, "no token for a non-member");
});
