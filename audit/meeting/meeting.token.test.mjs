// Unit coverage for the group-meeting ACCESS TOKEN and the canonical default-group resolver.
// Pure logic: no DB, no network, no LiveKit.
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildParticipantMetadata,
  decodeJwt,
  meetingRoomName,
  mintAdminToken,
  mintParticipantToken,
  readLivekitConfig,
  verifyJwt,
} from "../../src/lib/server/livekitToken.js";
import {
  DEFAULT_GROUP_NAME,
  DEFAULT_GROUP_ONLY_MESSAGE,
  isCanonicalDefaultName,
  isDefaultGroupDoc,
  resolveDefaultGroupId,
} from "../../src/lib/server/defaultGroup.js";

const KEY = "test-key";
const SECRET = "test-secret";

// ---- tokens -------------------------------------------------------------------
test("participant token carries the joinable room grant and the server identity", () => {
  const token = mintParticipantToken({
    apiKey: KEY,
    apiSecret: SECRET,
    identity: "65f000000000000000000001",
    name: "Ayesha",
    metadata: buildParticipantMetadata({ displayName: "Ayesha", language: "bn", canSpeak: true, officialMode: true }),
    room: meetingRoomName("abc"),
    nowMs: Date.UTC(2026, 0, 1, 0, 0, 0),
  });

  assert.equal(verifyJwt({ token, secret: SECRET }), true, "signature must verify with the secret");
  assert.equal(verifyJwt({ token, secret: "wrong" }), false, "a different secret must fail");

  const claims = decodeJwt(token);
  assert.equal(claims.header.alg, "HS256");
  assert.equal(claims.payload.iss, KEY);
  assert.equal(claims.payload.sub, "65f000000000000000000001");
  assert.equal(claims.payload.name, "Ayesha");
  assert.equal(claims.payload.video.roomJoin, true);
  assert.equal(claims.payload.video.room, "group-abc");
  assert.equal(claims.payload.video.canPublish, true);
  assert.equal(claims.payload.video.canSubscribe, true);
  // AUDIO + VIDEO + SCREEN SHARE: the SFU carries voice, camera, and screen presentations.
  assert.deepEqual(claims.payload.video.canPublishSources, [
    "camera",
    "microphone",
    "screen_share",
    "screen_share_audio",
  ]);
  assert.equal(claims.payload.video.roomAdmin, undefined, "a participant is NOT an admin");
  assert.ok(claims.payload.exp > claims.payload.iat);
  assert.ok(claims.payload.jti, "a unique id is always present");

  const metadata = JSON.parse(claims.payload.metadata);
  assert.deepEqual(metadata, {
    displayName: "Ayesha",
    photoURL: null,
    language: "bn",
    canSpeak: true,
    moderator: false,
    officialMode: true,
  });
});

test("a mute-all remint can narrow publish sources so a guest cannot restore the microphone", () => {
  const token = mintParticipantToken({
    apiKey: KEY,
    apiSecret: SECRET,
    identity: "guest",
    room: meetingRoomName("abc"),
    canPublishSources: ["camera"],
  });
  assert.deepEqual(decodeJwt(token).payload.video.canPublishSources, ["camera"]);
});

test("admin token is room-scoped and NOT joinable", () => {
  const claims = decodeJwt(mintAdminToken({ apiKey: KEY, apiSecret: SECRET, room: "group-abc" }));
  assert.equal(claims.payload.video.roomAdmin, true);
  assert.equal(claims.payload.video.room, "group-abc");
  assert.equal(claims.payload.video.roomJoin, undefined);
  assert.ok(claims.payload.exp - claims.payload.iat <= 300, "admin tokens are short-lived");
});

test("token minting refuses an incomplete configuration", () => {
  assert.throws(() => mintParticipantToken({ apiKey: "", apiSecret: SECRET, identity: "u", room: "r" }));
  assert.throws(() => mintParticipantToken({ apiKey: KEY, apiSecret: SECRET, identity: "", room: "r" }));
  assert.throws(() => mintParticipantToken({ apiKey: KEY, apiSecret: SECRET, identity: "u", room: "" }));
});

test("readLivekitConfig requires all three values and strips a trailing slash", () => {
  assert.equal(readLivekitConfig({}).configured, false);
  assert.equal(readLivekitConfig({ LIVEKIT_URL: "wss://x", LIVEKIT_API_KEY: "k" }).configured, false);
  const cfg = readLivekitConfig({
    LIVEKIT_URL: "wss://x/",
    LIVEKIT_API_KEY: "k",
    LIVEKIT_API_SECRET: "s",
  });
  assert.equal(cfg.configured, true);
  assert.equal(cfg.url, "wss://x");
});

// ---- canonical default group --------------------------------------------------
test("canonical name comparison ignores case and whitespace", () => {
  assert.equal(isCanonicalDefaultName(DEFAULT_GROUP_NAME), true);
  assert.equal(isCanonicalDefaultName("  global dialogue "), true);
  assert.equal(isCanonicalDefaultName("GLOBAL DIALOGUE"), true);
  assert.equal(isCanonicalDefaultName("Global Dialogue 2"), false);
  assert.equal(isCanonicalDefaultName(""), false);
  assert.equal(isCanonicalDefaultName(null), false);
});

test("a group qualifies as default by flag OR canonical name (legacy data)", () => {
  assert.equal(isDefaultGroupDoc({ _id: "1", name: "Other", isDefault: true }), true);
  assert.equal(isDefaultGroupDoc({ _id: "2", name: "Global Dialogue" }), true);
  assert.equal(isDefaultGroupDoc({ _id: "3", name: "Other", isDefault: false }), false);
  assert.equal(isDefaultGroupDoc(null), false);
});

test("the flagged group wins; otherwise the OLDEST canonical row is adopted", async () => {
  const older = { _id: "old", name: "Global Dialogue", createdAt: new Date("2024-01-01") };
  const newer = { _id: "new", name: "Global Dialogue", createdAt: new Date("2025-01-01") };
  const flagged = { _id: "flagged", name: "Renamed", isDefault: true };

  const makeDb = (rows) => ({
    collection: () => ({
      async findOne(filter, options) {
        if (filter.isDefault === true) return rows.find((row) => row.isDefault === true) ?? null;
        const canonical = rows.filter((row) => isCanonicalDefaultName(row.name));
        if (!canonical.length) return null;
        // The service asks for the oldest first.
        const sorted = [...canonical].sort((a, b) => a.createdAt - b.createdAt);
        return options?.sort?.createdAt === 1 ? sorted[0] : sorted[0];
      },
    }),
  });

  assert.equal(await resolveDefaultGroupId(makeDb([older, newer])), "old");
  assert.equal(await resolveDefaultGroupId(makeDb([older, newer, flagged])), "flagged");
  assert.equal(await resolveDefaultGroupId(makeDb([{ _id: "x", name: "Nope" }])), "");
});

test("the refusal message is the documented one", () => {
  assert.equal(
    DEFAULT_GROUP_ONLY_MESSAGE,
    "Video meetings are only enabled for the Global Dialogue group."
  );
});
