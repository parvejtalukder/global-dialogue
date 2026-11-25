// PURE client logic (part 2): the 50+ participant tile WINDOW.
import assert from "node:assert/strict";
import test from "node:test";

import {
  MEETING_PAGE_SIZE,
  MEETING_WINDOW_MAX,
  buildMeetingWindow,
  meetingShellLayout,
} from "../../src/lib/client/meeting.js";

const fiftyFive = Array.from({ length: 55 }, (_, index) => ({ identity: `user-${index}` }));

test("a 55-participant room is pageable and never renders more than the budget", () => {
  const first = buildMeetingWindow({ participants: fiftyFive, pageSize: MEETING_PAGE_SIZE.desktop });
  assert.equal(first.total, 55);
  assert.equal(first.pageCount, Math.ceil(55 / MEETING_PAGE_SIZE.desktop));
  assert.equal(first.tiles.length, MEETING_PAGE_SIZE.desktop);
  assert.equal(first.hasPrev, false);
  assert.equal(first.hasNext, true);
  assert.equal(first.hiddenCount, 55 - MEETING_PAGE_SIZE.desktop);

  const last = buildMeetingWindow({
    participants: fiftyFive,
    pageSize: MEETING_PAGE_SIZE.desktop,
    page: first.pageCount - 1,
  });
  assert.equal(last.hasNext, false);
  assert.equal(last.hasPrev, true);
});

test("a phone-sized window is capped at 4 tiles", () => {
  const windowed = buildMeetingWindow({
    participants: fiftyFive,
    pageSize: MEETING_PAGE_SIZE.mobile,
  });
  assert.equal(windowed.tiles.length, 4);
  assert.equal(windowed.pageCount, Math.ceil(55 / 4));
});

test("the page size can never exceed the hard window cap", () => {
  assert.equal(buildMeetingWindow({ participants: fiftyFive, pageSize: 999 }).tiles.length, MEETING_WINDOW_MAX);
});

test("an out-of-range page is clamped instead of rendering nothing", () => {
  const windowed = buildMeetingWindow({ participants: fiftyFive, pageSize: 9, page: 99 });
  assert.equal(windowed.page, windowed.pageCount - 1);
  assert.equal(windowed.tiles.length > 0, true);
});

test("the primary speaker is spliced into the window even when they are on another page", () => {
  const windowed = buildMeetingWindow({
    participants: fiftyFive,
    pageSize: 9,
    page: 0,
    floorSpeakerId: "user-54",
  });
  assert.equal(windowed.primarySpeakerId, "user-54");
  assert.equal(windowed.tiles.length, 9);
  assert.equal(windowed.tiles[0].identity, "user-54");
});

test("an active speaker (no floor) is also pinned", () => {
  const windowed = buildMeetingWindow({
    participants: fiftyFive,
    pageSize: 4,
    page: 0,
    activeSpeakerIds: ["user-40"],
  });
  assert.equal(windowed.primarySpeakerId, "user-40");
  assert.equal(windowed.tiles[0].identity, "user-40");
});

test("an empty room is a safe, empty window", () => {
  assert.deepEqual(buildMeetingWindow({ participants: [] }), {
    tiles: [],
    total: 0,
    page: 0,
    pageCount: 1,
    hasPrev: false,
    hasNext: false,
    primarySpeakerId: null,
    hiddenCount: 0,
  });
});

test("a single participant still renders one tile and one page", () => {
  const windowed = buildMeetingWindow({ participants: [{ identity: "solo" }] });
  assert.equal(windowed.tiles.length, 1);
  assert.equal(windowed.pageCount, 1);
  assert.equal(windowed.hasNext, false);
  assert.equal(windowed.hiddenCount, 0);
});

// ---- SHOW SHELL (meeting open = Caption Board only, no text chat/composer) ---------------
test("an OPEN meeting renders the stage + full-height Caption Board and NO text chat", () => {
  assert.deepEqual(meetingShellLayout({ meetingOpen: true }), {
    meetingOpen: true,
    stageVisible: true,
    // `flex-1 min-h-0`: the board owns the whole rail / the space under the stage.
    captionBoardExpanded: true,
    // The text timeline and composer are unmounted, so a phone cannot pop the keyboard.
    chatVisible: false,
    composerVisible: false,
  });
});

test("a CLOSED meeting restores the group chat timeline and composer", () => {
  assert.deepEqual(meetingShellLayout({ meetingOpen: false }), {
    meetingOpen: false,
    stageVisible: false,
    captionBoardExpanded: false,
    chatVisible: true,
    composerVisible: true,
  });
  // The default (no argument) is the normal chat room.
  assert.equal(meetingShellLayout().chatVisible, true);
  assert.equal(meetingShellLayout().captionBoardExpanded, false);
});
