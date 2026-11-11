// REAL MongoDB unique-index integration suite.
//
// STATUS: BLOCKED — mocked tests cannot prove duplicate prevention. This is the
// ONLY place that proves the UNIQUE indexes actually reject duplicate/concurrent
// inserts, against a real MongoDB. It uses an isolated throwaway DB and never
// modifies production indexes.
//
//   INDEX_INTEGRATION=1 MONGODB_URI=mongodb://localhost:27017 \
//   INDEX_TEST_DB=gd_groups_index_it node audit/groups/indexes.integration.test.mjs
import assert from "node:assert/strict";

if (process.env.INDEX_INTEGRATION !== "1") {
  console.log("BLOCKED - real MongoDB unique-index integration suite NOT run.");
  console.log("Requires INDEX_INTEGRATION=1 + MONGODB_URI.");
  console.log("Mocked tests do NOT prove duplicate/unique prevention.");
  process.exit(0);
}

const MONGO = process.env.MONGODB_URI;
assert.ok(MONGO, "MONGODB_URI is required");

const { ObjectId, MongoClient } = await import("mongodb");
const { GROUP_INDEX_PLAN, verifyIndexes } = await import("../../src/lib/server/indexPlan.js");

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}`);
  cond ? pass++ : fail++;
};

const client = new MongoClient(MONGO);
await client.connect();
const db = client.db(process.env.INDEX_TEST_DB || "gd_groups_index_it");

try {
  await db.dropDatabase();
  for (const spec of GROUP_INDEX_PLAN) {
    await db.collection(spec.collection).createIndex(spec.key, spec.options);
  }
  ok("preflight passes after creating the planned indexes", (await verifyIndexes(db)).ok === true);

  const gid = new ObjectId();
  const uid = new ObjectId();
  await db.collection("group_members").insertOne({ groupId: gid, userId: uid, status: "active", role: "member" });
  let dup = false;
  try {
    await db.collection("group_members").insertOne({ groupId: gid, userId: uid, status: "active", role: "member" });
  } catch (error) {
    dup = error.code === 11000;
  }
  ok("duplicate (groupId,userId) membership insert is rejected", dup);

  const uid2 = new ObjectId();
  const results = await Promise.allSettled([
    db.collection("group_members").insertOne({ groupId: gid, userId: uid2, status: "active" }),
    db.collection("group_members").insertOne({ groupId: gid, userId: uid2, status: "active" }),
  ]);
  ok("concurrent duplicate membership insert -> exactly one success", results.filter((r) => r.status === "fulfilled").length === 1);

  const hid = new ObjectId();
  await db.collection("group_hands").insertOne({ groupId: gid, userId: hid, seq: 1 });
  let handDup = false;
  try {
    await db.collection("group_hands").insertOne({ groupId: gid, userId: hid, seq: 2 });
  } catch (error) {
    handDup = error.code === 11000;
  }
  ok("duplicate raised hand is rejected", handDup);
} finally {
  await db.dropDatabase();
  await client.close();
}

console.log(`SUMMARY indexes.integration: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
