// One-time per-process realtime setup.
//
// Creates the delivery bus and, ONLY when explicitly configured, attaches a Redis
// Pub/Sub relay for CROSS-INSTANCE delivery (the currently selected
// infrastructure). Redis is a declared runtime dependency but the CONNECTION is
// optional: without REDIS_URL/REALTIME_BUS=redis the bus is a pure in-process
// fan-out (exactly the single-instance behaviour).
import { createClient } from "redis";
import { createRealtimeBus, getRealtimeBus, setRealtimeBus } from "../realtime/bus.js";

// Concurrent callers must share ONE initialization (a cold start can receive
// several requests before Redis finishes connecting).
let initPromise = null;

export const ensureRealtime = async () => {
  const existing = getRealtimeBus();
  if (existing) return existing;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const bus = createRealtimeBus({});
    setRealtimeBus(bus);

    const url = process.env.REDIS_URL;
    if (!url || process.env.REALTIME_BUS !== "redis") return bus;

    // PUBLISH capability: every process that may EMIT needs this. Subscribing is
    // deliberately NOT done here — only connection-serving instances need it.
    try {
      const pub = createClient({ url });
      await pub.connect();
      bus.setPublisher({ publish: (channel, message) => pub.publish(channel, message) });
      bus.setRedisClient(pub);
      console.log("realtime: redis publisher ready");
    } catch (error) {
      console.error("realtime: redis publisher unavailable:", error?.code || "redis_error");
    }
    return bus;
  })();

  return initPromise;
};

// SUBSCRIBE capability: only instances that SERVE sockets need incoming
// cross-instance messages (the /api/realtime endpoint).
let subscribePromise = null;
export const ensureRealtimeSubscriber = async () => {
  const bus = await ensureRealtime();
  if (!bus.isCrossInstance()) return false;
  if (bus.subscribed?.()) return true;
  if (subscribePromise) return subscribePromise;

  subscribePromise = (async () => {
    const url = process.env.REDIS_URL;
    try {
      const sub = createClient({ url });
      await sub.connect();
      await sub.subscribe(bus.channel, (message) => {
        try {
          bus.receive(message);
        } catch {
          // a malformed cross-instance message must never break this instance
        }
      });
      bus.markSubscribed();
      console.log("realtime: redis subscriber ready");
      return true;
    } catch (error) {
      console.error("realtime: redis subscriber unavailable:", error?.code || "redis_error");
      return false;
    }
  })();

  return subscribePromise;
};

// Accurate capability of THIS process: callers must not assume cross-instance
// delivery is available.
export const realtimeStatus = () => {
  const bus = getRealtimeBus();
  return {
    initialized: Boolean(bus),
    crossInstance: Boolean(bus?.isCrossInstance?.()),
    transport: process.env.NEXT_PUBLIC_REALTIME_TRANSPORT === "ws" ? "ws" : "socketio",
  };
};

// Raw Redis client for the SHARED group limiter (null when not configured).
export const getSharedRedisClient = () => getRealtimeBus()?.getRedisClient?.() ?? null;

