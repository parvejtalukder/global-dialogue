// LIVE TURN TRANSLATION: the floor holder's transcript reaches other members WHILE they are
// still speaking — as a live caption and in the chat — without finalizing the turn or
// refreshing the page.
import assert from "node:assert/strict";
import test from "node:test";

import { liveCaption } from "../../src/lib/client/meeting.js";
import { mergeTurns, readerText } from "../../src/lib/client/groupReducer.js";

const SPEAKER = "speaker-1";
const RECORDING = {
  turnId: 7,
  _id: "turn-7",
  speakerId: SPEAKER,
  speakerLanguage: "en",
  state: "recording",
  transcript: { originalText: "hello everyone", transcriptRevision: 2 },
  translations: {},
};

test("no caption without an active recording turn", () => {
  assert.equal(liveCaption({ turns: [], floorSpeakerId: SPEAKER }), null);
  assert.equal(
    liveCaption({ turns: [{ ...RECORDING, state: "final" }], floorSpeakerId: SPEAKER }),
    null,
    "a finalized turn belongs to the chat, not the live caption"
  );
  assert.equal(
    liveCaption({ turns: [RECORDING], floorSpeakerId: null }),
    null,
    "nobody holds the floor"
  );
});

test("the live caption shows the SOURCE text until a translation lands", () => {
  const caption = liveCaption({ turns: [RECORDING], readerLanguage: "bn", floorSpeakerId: SPEAKER });
  assert.equal(caption.text, "hello everyone");
  assert.equal(caption.translated, false);
  assert.equal(caption.translatedText, null);
  assert.equal(caption.turnId, 7);
});

test("the live caption switches to the TRANSLATION as soon as it arrives", () => {
  const live = {
    ...RECORDING,
    translations: { bn: { text: "সবাইকে শুভেচ্ছা", revision: 2, status: "done" } },
  };
  const caption = liveCaption({ turns: [live], readerLanguage: "bn", floorSpeakerId: SPEAKER });
  assert.equal(caption.text, "সবাইকে শুভেচ্ছা");
  assert.equal(caption.translated, true);
  assert.equal(caption.translatedText, "সবাইকে শুভেচ্ছা");
  assert.equal(caption.language, "bn");
  assert.equal(caption.originalText, "hello everyone");
});

test("a reader with no translation for their language still sees the source", () => {
  const live = {
    ...RECORDING,
    translations: { bn: { text: "সবাইকে শুভেচ্ছা", revision: 2, status: "done" } },
  };
  const caption = liveCaption({ turns: [live], readerLanguage: "fr", floorSpeakerId: SPEAKER });
  assert.equal(caption.text, "hello everyone");
  assert.equal(caption.translated, false);
});

test("a live `groupTurn` with a translation updates the CHAT text without finalizing", () => {
  // 1) the native snapshot arrives first (this is the immediate emit)
  let turns = mergeTurns([], [{ ...RECORDING }]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].state, "recording");
  assert.equal(readerText(turns[0], "bn").text, "hello everyone");

  // 2) the enriched emit for the SAME revision lands with the translation attached
  const enriched = {
    ...RECORDING,
    translations: { bn: { text: "সবাইকে শুভেচ্ছা", revision: 2, status: "done" } },
  };
  turns = mergeTurns(turns, [enriched]);
  assert.equal(turns.length, 1, "the same turn is updated in place, never duplicated");
  assert.equal(turns[0].state, "recording", "still live — nothing was finalized");
  assert.equal(readerText(turns[0], "bn").text, "সবাইকে শুভেচ্ছা");
  assert.equal(readerText(turns[0], "bn").showing, "translated");
  // the speaker keeps reading their own words
  assert.equal(readerText(turns[0], "en").text, "hello everyone");
});

test("a NEWER live revision still wins over an older translated one", () => {
  const translated = {
    ...RECORDING,
    translations: { bn: { text: "সবাইকে শুভেচ্ছা", revision: 2, status: "done" } },
  };
  const newerNative = {
    ...RECORDING,
    transcript: { originalText: "hello everyone welcome", transcriptRevision: 3 },
  };
  const merged = mergeTurns(mergeTurns([], [translated]), [newerNative]);
  assert.equal(merged[0].transcript.transcriptRevision, 3, "the newer snapshot is kept");
  assert.equal(merged[0].translations.bn.text, "সবাইকে শুভেচ্ছা", "the last translation is retained");
});
