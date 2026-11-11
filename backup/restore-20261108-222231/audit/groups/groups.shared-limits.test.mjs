// Shared (cross-instance) group request limits (MOCKED Redis).
// Proves the Redis-backed limiter enforces ONE combined budget across separate
// service instances, and that the no-Redis fallback is explicitly per-process.
import { makeGroupLimiter, makeSharedGroupLimiter } from "../../src/lib/server/groupLimits.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// Minimal in-memory Redis for INCR + PEXPIRE.
const mkRedis = () => {
  const kv = new Map();
  return {
    async incr(k) {
      const v = (Number(kv.get(k)) || 0) + 1;
      kv.set(k, String(v));
      return v;
    },
    async pexpire() {
      return 1;
    },
  };
};

const LIMITS = { join: { max: 3, windowMs: 60000 } };

const main = async () => {
  // ---- shared across two INDEPENDENT instances -----------------------------
  const redis = mkRedis();
  const instA = makeSharedGroupLimiter(async () => redis, { limits: LIMITS });
  const instB = makeSharedGroupLimiter(async () => redis, { limits: LIMITS });
  const now = 1_000_000;

  const r1 = await instA.check({ action: "join", userId: "u1", groupId: "g1", now });
  const r2 = await instB.check({ action: "join", userId: "u1", groupId: "g1", now });
  const r3 = await instA.check({ action: "join", userId: "u1", groupId: "g1", now });
  const r4 = await instB.check({ action: "join", userId: "u1", groupId: "g1", now });
  ok("first three requests (split across instances) are allowed", r1.allowed && r2.allowed && r3.allowed);
  ok("the FOURTH request is denied even though it hits the OTHER instance", r4.allowed === false);
  ok("denial reports a positive retryAfterMs", r4.retryAfterMs > 0);

  // A different (action,user,group,window) is a separate budget.
  const r5 = await instB.check({ action: "join", userId: "u2", groupId: "g1", now });
  ok("a different user has an independent shared budget", r5.allowed === true);
  const r6 = await instA.check({ action: "join", userId: "u1", groupId: "g1", now: now + 60000 });
  ok("a new window resets the shared budget", r6.allowed === true);

  // ---- documented fallback: no Redis => per-process (NOT shared) -----------
  const localA = makeSharedGroupLimiter(async () => null, { limits: LIMITS });
  const localB = makeSharedGroupLimiter(async () => null, { limits: LIMITS });
  await localA.check({ action: "join", userId: "u1", groupId: "g1", now });
  await localA.check({ action: "join", userId: "u1", groupId: "g1", now });
  await localA.check({ action: "join", userId: "u1", groupId: "g1", now });
  const localBFirst = await localB.check({ action: "join", userId: "u1", groupId: "g1", now });
  ok("without Redis the fallback is per-process (second instance is independent)", localBFirst.allowed === true);
  const localAFourth = await localA.check({ action: "join", userId: "u1", groupId: "g1", now });
  ok("the fallback still enforces the limit within one instance", localAFourth.allowed === false);

  // ---- the plain process-local limiter is unchanged ------------------------
  const plain = makeGroupLimiter(LIMITS);
  const p1 = plain.check({ action: "join", userId: "x", groupId: "g", now: 1 });
  ok("makeGroupLimiter still works synchronously", p1.allowed === true);

  console.log(out.join("\n"));
  console.log(`SUMMARY groups.shared-limits (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
