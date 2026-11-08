// Real BullMQ worker wiring. Kept separate from worker-core.js (pure logic) so
// the logic stays unit-testable without Redis/bullmq installed.
import { queueConfig, TRANSLATION_QUEUE_NAME } from "./config.js";
import { getRedis } from "./redis.js";
import { processIntent, processGroupIntent, isDeferral } from "./worker-core.js";
import { emitToRooms } from "./emitter.js";
import { getIntent, markDone, markFailed, INTENT, JOB_KIND } from "./intents.js";
import { isHighKind } from "./scheduler.js";
import {
  acquireProviderSlot,
  setProviderPause,
  providerPauseRemainingMs,
} from "./ratelimit.js";
import {
  acquireGlobalSlot,
  releaseGlobalSlot,
  acquireSessionLease,
  renewSessionLease,
  releaseSessionLease,
  getSessionFence,
  defaultToken,
} from "./leases.js";
import { applyTextTranslation } from "../server/translation-apply.js";
import { publicLiveMessage } from "../server/live.js";
import { publicTurn } from "../server/groups.js";
import { ObjectId } from "mongodb";

const SETTLE_STATUSES = [INTENT.DONE, INTENT.FAILED, INTENT.SUPERSEDED];

export async function startWorker({ getDB, translateText, createLiveService }) {
  const cfg = queueConfig();
  if (!cfg.enabled) {
    throw new Error("TRANSLATION_QUEUE is not enabled (set TRANSLATION_QUEUE=1).");
  }
  const specifier = "bullmq"; // optional dep: do not resolve at build time
  const { Worker } = await import(specifier);
  const connection = await getRedis();
  let workerRef = null;

  // A LOCAL deferral (our own rate limit / busy session lease) must NOT consume a
  // provider retry attempt. Map it onto BullMQ's rate-limit path.
  const defer = (retryAfterMs) => {
    const delay = Math.max(500, Math.min(Number(retryAfterMs) || 1000, 60000));
    if (workerRef && typeof workerRef.rateLimit === "function") {
      workerRef.rateLimit(delay);
    }
    throw new Worker.RateLimitError();
  };

  // Shared provider limiter (across EVERY worker) + extend-only Retry-After.
  const limitedTranslate = async (text, source, target, options) => {
    const paused = await providerPauseRemainingMs(connection);
    if (paused > 0) {
      const error = new Error("provider paused");
      error.isDeferral = true;
      error.retryAfterMs = paused;
      throw error;
    }
    const slot = await acquireProviderSlot(connection, {
      max: cfg.rateMax,
      durationMs: cfg.rateDurationMs,
    });
    if (!slot.allowed) {
      const error = new Error("provider rate limited (local)");
      error.isDeferral = true;
      error.retryAfterMs = slot.retryAfterMs;
      throw error;
    }
    try {
      return await translateText(text, source, target, options);
    } catch (error) {
      if (error && error.code === "provider_rate_limit" && error.retryAfterMs) {
        // Extend-only: a shorter concurrent pause can never shrink this one.
        await setProviderPause(connection, { retryAfterMs: error.retryAfterMs });
      }
      throw error;
    }
  };

  const depsFor = (db, service, lease, owner) => ({
    loadIntent: (id) => getIntent(db, id),
    loadMessage: (intent) =>
      db.collection("messages").findOne({ _id: intent.messageId }),
    translateText: limitedTranslate,
    checkFence: lease
      ? async (intent) =>
          (await getSessionFence(connection, intent.sessionId)) <= lease.fence
      : undefined,
    applyText: async ({ intent, translatedText, status, errorCode }) => {
      const updated = await applyTextTranslation({
        db,
        messageId: intent.messageId,
        translatedText,
        status,
        errorCode,
        emit: async (doc, st) => {
          const rooms = [`user:${doc.receiverId}`, `user:${doc.senderId}`];
          if (st === "done") {
            await emitToRooms(rooms, "messageTranslated", {
              _id: String(doc._id),
              translatedText: doc.textMessage.translatedText,
            });
          } else {
            await emitToRooms(rooms, "messageTranslationFailed", {
              _id: String(doc._id),
            });
          }
        },
      });
      return updated;
    },
    applyLive: async ({ intent, translatedText, status, errorCode }) => {
      const updated = await service.applyTranslation({
        sessionId: intent.sessionId,
        revision: intent.revision,
        forState: intent.forState,
        translatedText,
        status,
        claim: intent.claim,
        errorCode,
        owner,
      });
      if (updated) {
        await emitToRooms(
          [`user:${updated.receiverId}`, `user:${updated.senderId}`],
          "liveMessage",
          publicLiveMessage(updated)
        );
      }
      return updated;
    },
    markDone: (id) => markDone(db, id),
    markFailed: (id, code) => markFailed(db, id, code),
    markSuperseded: (id) =>
      db.collection("translation_intents").findOneAndUpdate(
        { _id: id },
        { $set: { status: INTENT.SUPERSEDED, updatedAt: new Date() } },
        { returnDocument: "after" }
      ),
  });

  // Publish a group turn ONLY to the personal rooms of CURRENT active members —
  // never to the (possibly stale) group room — so removed/unauthorized members
  // receive no protected content. Each member's own sockets pick their language.
  const emitGroupTurnToMembers = async (db, groupId, turn) => {
    const members = await db
      .collection("group_members")
      .find({ groupId: new ObjectId(groupId), status: "active" })
      .toArray();
    const payload = publicTurn(turn);
    for (const member of members) {
      await emitToRooms([`user:${String(member.userId)}`], "groupTurn", payload);
    }
  };

  const groupDepsFor = (db) => ({
    loadIntent: (id) => getIntent(db, id),
    loadGroupTurn: (intent) =>
      db.collection("group_turns").findOne({
        groupId: new ObjectId(intent.groupId),
        turnId: intent.turnId,
      }),
    // Atomic dedupe per (language, revision, mode, attempt): a duplicate delivery
    // cannot claim an already-owned key.
    claimGroupTranslation: async ({ intent }) => {
      const key = `${intent.revision ?? 0}:${intent.mode}:${intent.attempt ?? 1}`;
      const claimed = await db.collection("group_turns").findOneAndUpdate(
        {
          groupId: new ObjectId(intent.groupId),
          turnId: intent.turnId,
          [`translations.${intent.language}.pendingKey`]: { $ne: key },
        },
        {
          $set: {
            [`translations.${intent.language}.pendingKey`]: key,
            [`translations.${intent.language}.status`]: "pending",
            [`translations.${intent.language}.updatedAt`]: new Date(),
          },
        },
        { returnDocument: "after" }
      );
      return Boolean(claimed);
    },
    translateText: limitedTranslate,
    // Atomic commit guarded by the claim key. On failure only THIS language is
    // touched — previously readable text/revision is preserved.
    applyGroupTranslation: async ({ intent, translatedText, status, errorCode }) => {
      const key = `${intent.revision ?? 0}:${intent.mode}:${intent.attempt ?? 1}`;
      const lang = intent.language;
      const set = {
        [`translations.${lang}.status`]: status,
        [`translations.${lang}.updatedAt`]: new Date(),
      };
      if (status === "done") {
        set[`translations.${lang}.text`] = translatedText;
        set[`translations.${lang}.revision`] = intent.revision;
        set[`translations.${lang}.mode`] = intent.mode;
        set[`translations.${lang}.errorCode`] = null;
      } else {
        set[`translations.${lang}.errorCode`] = errorCode || "translate_error";
      }
      const updated = await db.collection("group_turns").findOneAndUpdate(
        {
          groupId: new ObjectId(intent.groupId),
          turnId: intent.turnId,
          [`translations.${lang}.pendingKey`]: key,
        },
        { $set: set },
        { returnDocument: "after" }
      );
      if (updated) await emitGroupTurnToMembers(db, String(intent.groupId), updated);
      return updated;
    },
    markDone: (id) => markDone(db, id),
    markFailed: (id, code) => markFailed(db, id, code),
    markSuperseded: (id) =>
      db.collection("translation_intents").findOneAndUpdate(
        { _id: id },
        { $set: { status: INTENT.SUPERSEDED, updatedAt: new Date() } },
        { returnDocument: "after" }
      ),
  });


  const handler = async (job) => {
    const db = await getDB();
    const intent = await getIntent(db, job.data.intentId);
    if (!intent) return { outcome: "missing" };
    if (SETTLE_STATUSES.includes(intent.status)) {
      return { outcome: "already_settled" };
    }

    // Queue-GLOBAL concurrency across ALL workers (BullMQ's own ceiling is per
    // worker). A local deferral does not consume an attempt.
    const slot = await acquireGlobalSlot(connection, {
      max: cfg.globalConcurrency,
      leaseMs: cfg.globalSlotLeaseMs,
      classType: isHighKind(intent.kind) ? "hi" : "lo",
      reserveHi: cfg.reservedForText,
    });
    if (!slot.acquired) return defer(slot.retryAfterMs);

    let lease = null;
    let renewTimer = null;
    const owner = defaultToken();
    const service = createLiveService({ getDB, translateText, getIO: () => null });
    try {
      if (intent.sessionId) {
        lease = await acquireSessionLease(connection, {
          sessionId: intent.sessionId,
          owner,
          ttlMs: cfg.sessionLeaseTtlMs,
        });
        if (!lease.acquired) return defer(lease.retryAfterMs);
        renewTimer = setInterval(() => {
          void renewSessionLease(connection, {
            sessionId: intent.sessionId,
            owner,
            ttlMs: cfg.sessionLeaseTtlMs,
          });
        }, cfg.sessionLeaseRenewMs);
        if (renewTimer.unref) renewTimer.unref();
        // Establish the execution fence BEFORE translating; the result commit
        // checks it ATOMICALLY, so a superseded worker cannot write a result.
        await service.claimExecution({ sessionId: intent.sessionId, owner });
      }

      if (intent.kind === JOB_KIND.GROUP_TURN) {
        return await processGroupIntent({
          intentId: job.data.intentId,
          deps: groupDepsFor(db),
        });
      }
      return await processIntent({
        intentId: job.data.intentId,
        deps: depsFor(db, service, lease, owner),
      });
    } catch (error) {
      if (isDeferral(error)) return defer(error.retryAfterMs);
      throw error;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (lease) {
        await releaseSessionLease(connection, {
          sessionId: intent.sessionId,
          owner,
        }).catch(() => {});
      }
      await releaseGlobalSlot(connection, { token: slot.token }).catch(() => {});
    }
  };

  const worker = new Worker(TRANSLATION_QUEUE_NAME, handler, {
    connection,
    prefix: cfg.prefix,
    concurrency: cfg.concurrency, // per-worker cap; global cap is the semaphore
    limiter: { max: cfg.rateMax, duration: cfg.rateDurationMs },
  });
  workerRef = worker;

  worker.on("error", () => {
    // Never log payloads/credentials.
  });

  // Terminal failure (attempts exhausted): settle the intent AND the message.
  // (BullMQ does NOT emit this for local deferrals handled via RateLimitError.)
  worker.on("failed", async (job, error) => {
    try {
      const attempts = (job && job.opts && job.opts.attempts) || 1;
      if (!job || job.attemptsMade < attempts) return; // BullMQ will retry
      const db = await getDB();
      const intent = await getIntent(db, job.data.intentId);
      if (!intent) return;
      const service = createLiveService({ getDB, translateText, getIO: () => null });
      const deps = depsFor(db, service, null, null);
      const code = (error && error.code) || "provider_error";
      const isText =
        intent.kind === "TEXT" ||
        (intent.kind === "RETRY" && intent.forState === "text");
      await (isText ? deps.applyText : deps.applyLive)({
        intent,
        translatedText: null,
        status: "failed",
        errorCode: code,
      });
      await deps.markFailed(intent._id, code);
    } catch {
      // Never log payloads.
    }
  });

  return worker;
}

