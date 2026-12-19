// SPOTLIGHT SELECTION: who takes the big stage, and who drops into the bubbles strip.
import assert from "node:assert/strict";
import test from "node:test";

import {
  MEETING_BUBBLE_PAGE_SIZE,
  buildSpotlightLayout,
  pickSpotlight,
} from "../../src/lib/client/meeting.js";

const person = (identity) => ({ identity, name: identity, cameraEnabled: true });
const ROOM = [person("me"), person("alice"), person("bob"), person("carol")];
const SELF = "me";

test("the ACTIVE speaker takes the spotlight over the floor (the stage follows the audio)", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    floorSpeakerId: "alice",
    activeSpeakerIds: ["bob"],
    currentUserId: SELF,
  });
  assert.equal(spotlight.identity, "bob");
});

test("with nobody audible, the FLOOR holder (host) is the fallback", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    floorSpeakerId: "alice",
    activeSpeakerIds: [],
    currentUserId: SELF,
  });
  assert.equal(spotlight.identity, "alice");
});

test("without a floor, a LiveKit active speaker takes the spotlight", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    activeSpeakerIds: ["bob"],
    currentUserId: SELF,
  });
  assert.equal(spotlight.identity, "bob");
});

test("SELF-FALLBACK: when nobody speaks, the local user is shown large", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    activeSpeakerIds: [],
    floorSpeakerId: null,
    currentUserId: SELF,
  });
  assert.equal(spotlight.identity, SELF);
});

test("a silent show frames the HOST before falling back to the local user", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    activeSpeakerIds: [],
    floorSpeakerId: null,
    hostSpeakerId: "carol",
    currentUserId: SELF,
  });
  assert.equal(spotlight.identity, "carol");
});

test("a manual PIN wins over the floor and the active speaker", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    floorSpeakerId: "alice",
    activeSpeakerIds: ["bob"],
    currentUserId: SELF,
    pinnedId: "carol",
  });
  assert.equal(spotlight.identity, "carol");
});

test("a stale pin (participant left) falls back to the automatic choice", () => {
  const spotlight = pickSpotlight({
    participants: ROOM,
    floorSpeakerId: "alice",
    currentUserId: SELF,
    pinnedId: "gone",
  });
  assert.equal(spotlight.identity, "alice");
});

test("a silent room where the local user is not listed shows the first participant", () => {
  const spotlight = pickSpotlight({
    participants: [person("alice"), person("bob")],
    currentUserId: "not-in-room",
  });
  assert.equal(spotlight.identity, "alice");
});

test("an empty room has no spotlight", () => {
  assert.equal(pickSpotlight({ participants: [], currentUserId: SELF }), null);
  const layout = buildSpotlightLayout({ participants: [], currentUserId: SELF });
  assert.equal(layout.spotlight, null);
  assert.equal(layout.spotlightId, null);
  assert.deepEqual(layout.bubbles, []);
  assert.equal(layout.total, 0);
  assert.equal(layout.pageCount, 1);
});

test("the spotlight is EXCLUDED from the bubbles strip", () => {
  const layout = buildSpotlightLayout({
    participants: ROOM,
    floorSpeakerId: "alice",
    currentUserId: SELF,
  });
  assert.equal(layout.spotlight.identity, "alice");
  assert.deepEqual(layout.bubbles.map((p) => p.identity), ["me", "bob", "carol"]);
  assert.equal(
    layout.bubbles.some((p) => p.identity === "alice"),
    false,
    "nobody may appear twice"
  );
  assert.equal(layout.total, ROOM.length - 1);
});

test("the self-fallback is also excluded from the bubbles strip", () => {
  const layout = buildSpotlightLayout({ participants: ROOM, currentUserId: SELF });
  assert.equal(layout.spotlight.identity, SELF);
  assert.deepEqual(layout.bubbles.map((p) => p.identity), ["alice", "bob", "carol"]);
});

test("a pinned participant is removed from the bubbles and shown on the stage", () => {
  const layout = buildSpotlightLayout({
    participants: ROOM,
    currentUserId: SELF,
    pinnedId: "carol",
  });
  assert.equal(layout.spotlightId, "carol");
  assert.equal(layout.bubbles.some((p) => p.identity === "carol"), false);
});

// ---- pagination of the bubbles strip ------------------------------------------------
const bigRoom = Array.from({ length: 51 }, (_, index) => person(`user-${index}`));

test("50+ participants are paginated in the strip (spotlight excluded)", () => {
  const desktop = buildSpotlightLayout({
    participants: bigRoom,
    floorSpeakerId: "user-0",
    currentUserId: "user-1",
    pageSize: MEETING_BUBBLE_PAGE_SIZE.desktop,
  });
  assert.equal(desktop.spotlightId, "user-0");
  assert.equal(desktop.total, 50, "everyone except the spotlight");
  assert.equal(desktop.bubbles.length, MEETING_BUBBLE_PAGE_SIZE.desktop);
  assert.equal(desktop.pageCount, Math.ceil(50 / MEETING_BUBBLE_PAGE_SIZE.desktop));
  assert.equal(desktop.hiddenCount, 50 - MEETING_BUBBLE_PAGE_SIZE.desktop);
  assert.equal(desktop.hasPrev, false);
  assert.equal(desktop.hasNext, true);

  const mobile = buildSpotlightLayout({
    participants: bigRoom,
    currentUserId: "user-1",
    pageSize: MEETING_BUBBLE_PAGE_SIZE.mobile,
  });
  assert.equal(mobile.bubbles.length, MEETING_BUBBLE_PAGE_SIZE.mobile);
  assert.equal(mobile.pageCount, Math.ceil(50 / MEETING_BUBBLE_PAGE_SIZE.mobile));
});

test("an out-of-range bubble page is clamped, and the last page is partial", () => {
  const layout = buildSpotlightLayout({
    participants: bigRoom,
    currentUserId: "user-1",
    pageSize: 12,
    page: 99,
  });
  assert.equal(layout.page, layout.pageCount - 1);
  assert.ok(layout.bubbles.length > 0);
  assert.equal(layout.hasNext, false);

  const lastCount = layout.total - (layout.pageCount - 1) * 12;
  assert.equal(layout.bubbles.length, lastCount);
  // `hiddenCount` means "not visible on THIS page" (the earlier pages), not "unreachable".
  assert.equal(layout.hiddenCount, layout.total - lastCount);
});

test("the bubble budget is capped even when a caller asks for a huge page", () => {
  const layout = buildSpotlightLayout({ participants: bigRoom, pageSize: 999 });
  assert.ok(layout.bubbles.length <= 12);
});
