// Realtime core (MOCKED; NO network, NO Redis). Proves room naming, per-instance
// registry semantics, the delivery bus (local + optional cross-instance), the
// revocation control message, and the getIO() facade that keeps existing route
// handlers working on Vercel.
import {
  groupRoom,
  participantRooms,
  userRoom,
  canJoinGroupRoom,
  shouldDropOnMembershipChange,
} from "../../src/lib/realtime/rooms.js";
import { createRegistry } from "../../src/lib/realtime/registry.js";
import { createRealtimeBus, setRealtimeBus } from "../../src/lib/realtime/bus.js";
import { getIO } from "../../src/lib/server/socket.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const mkSock = (id, userId, received) => ({
  id,
  userId,
  emit: (event, payload) => received.push({ id, event, payload }),
});

const main = async () => {
  // ---- rooms ----
  ok("user room naming", userRoom("u1") === "user:u1");
  ok("group room naming", groupRoom("g1") === "group:g1");
  ok("DM rooms are exactly the two participants", participantRooms({ senderId: "a", receiverId: "b" }).join(",") === "user:a,user:b");
  ok("DM rooms are deduplicated", participantRooms({ senderId: "a", receiverId: "a" }).length === 1);
  ok("an active member may join the group room", canJoinGroupRoom({ membership: { status: "active" }, isSystemAdmin: false }) === true);
  ok("a system admin may join the group room", canJoinGroupRoom({ membership: null, isSystemAdmin: true }) === true);
  ok("an ordinary nonmember is refused", canJoinGroupRoom({ membership: null, isSystemAdmin: false }) === false);
  ok(
    "membership removal drops the affected user",
    shouldDropOnMembershipChange({ membership: null, userId: "u1", actorId: "u1" }) === true &&
      shouldDropOnMembershipChange({ membership: null, userId: "u1", actorId: "u2" }) === false
  );

  // ---- registry ----
  {
    const rec = [];
    const reg = createRegistry();
    reg.add(mkSock("s1", "u1", rec));
    reg.add(mkSock("s2", "u1", rec));
    reg.add(mkSock("s3", "u2", rec));
    reg.join("s1", userRoom("u1"));
    reg.join("s2", userRoom("u1"));
    reg.join("s3", userRoom("u2"));
    reg.join("s1", groupRoom("g1"));
    reg.join("s2", groupRoom("g1"));

    ok("socketsIn(user room) returns both of the user's sockets", reg.socketsIn([userRoom("u1")]).length === 2);
    ok("socketsIn(group room) returns only joined sockets", reg.socketsIn([groupRoom("g1")]).length === 2);
    ok("socketsIn across rooms is deduplicated", reg.socketsIn([userRoom("u1"), groupRoom("g1")]).length === 2);
    ok("join is idempotent", reg.join("s1", groupRoom("g1")) === false);

    const affected = reg.revokeRoomForUser("u1", groupRoom("g1"));
    ok("revokeRoomForUser drops every socket of that user", affected.length === 2 && reg.socketsIn([groupRoom("g1")]).length === 0);
    ok("revocation does not touch other users", reg.isRoomMember("s3", userRoom("u2")) === true);

    // Socket.IO mirror: io.in(fromRoom).socketsLeave(otherRoom)
    reg.join("s3", groupRoom("g1"));
    const left = reg.leaveRoom(userRoom("u2"), groupRoom("g1"));
    ok("leaveRoom mirrors io.in(room).socketsLeave(other)", left.length === 1 && reg.isRoomMember("s3", groupRoom("g1")) === false);

    const delivered = reg.deliver("s3", "ping", { n: 1 });
    ok("deliver reaches the socket transport", delivered === true && rec.at(-1).event === "ping");
    reg.remove("s3");
    ok("remove cleans up the socket", reg.size() === 2);
  }

  // ---- bus: local delivery + optional cross-instance publish/receive ----
  {
    const rec = [];
    const registry = createRegistry();
    registry.add(mkSock("s1", "u1", rec));
    registry.join("s1", groupRoom("g1"));
    const published = [];
    const bus = createRealtimeBus({ registry, publisher: { publish: async (ch, msg) => published.push({ ch, msg }) } });

    const n = await bus.publish({ event: "groupTurn", payload: { t: 1 }, rooms: [groupRoom("g1")] });
    ok("publish delivers locally", n === 1 && rec.at(-1).event === "groupTurn");
    ok(
      "publish also fans out to the cross-instance channel",
      published.length === 1 && JSON.parse(published[0].msg).event === "groupTurn"
    );

    // Another instance receives that message and delivers to ITS local sockets.
    const rec2 = [];
    const reg2 = createRegistry();
    reg2.add(mkSock("x1", "u9", rec2));
    reg2.join("x1", groupRoom("g1"));
    const bus2 = createRealtimeBus({ registry: reg2 });
    const delivered = bus2.receive(published[0].msg);
    ok("a second instance delivers the message to its own socket", delivered === 1 && rec2.at(-1).event === "groupTurn");
    ok("receive never re-publishes (no loops)", published.length === 1);
    ok("malformed bus payload is ignored", bus2.receive("{not json") === 0);

    // Revocation control message (member removal).
    const pub2 = [];
    const bus3 = createRealtimeBus({ registry, publisher: { publish: async (ch, msg) => pub2.push(msg) } });
    await bus3.publishRevoke("u1", groupRoom("g1"));
    ok("publishRevoke drops the user locally", registry.socketsIn([groupRoom("g1")]).length === 0);
    ok(
      "publishRevoke also notifies other instances",
      pub2.length === 1 && JSON.parse(pub2[0]).event === "__revoke_room"
    );

    registry.join("s1", groupRoom("g1"));
    bus3.receive(pub2[0]);
    ok("a remote revoke removes the user from the room here", registry.socketsIn([groupRoom("g1")]).length === 0);
  }

  // ---- getIO() facade keeps EXISTING route handlers working on Vercel ----
  {
    const rec = [];
    const bus = createRealtimeBus({});
    bus.registry.add(mkSock("s1", "u1", rec));
    bus.registry.join("s1", userRoom("u1"));
    bus.registry.join("s1", groupRoom("g7"));
    setRealtimeBus(bus);

    const io = getIO();
    ok("getIO returns a facade when no Socket.IO server exists", Boolean(io) && typeof io.to === "function");
    // `emit` is ASYNC: it awaits publisher readiness before publishing.
    const r1 = await io.to([`user:u1`]).emit("newMessage", { m: 1 });
    const r2 = await io.to(`user:u1`).emit("liveMessage", { m: 2 });
    ok("existing io.to(room).emit(...) calls deliver via the bus", rec.length === 2 && rec[0].event === "newMessage");
    ok("io.to accepts a single room string too", rec[1].event === "liveMessage");
    ok("emit returns an accurate delivery result", r1 && r1.delivered >= 1 && "crossInstance" in r1);

    const left = io.in(userRoom("u1")).socketsLeave(groupRoom("g7"));
    ok("io.in(room).socketsLeave(other) mirrors Socket.IO", left.length === 1 && bus.registry.isRoomMember("s1", groupRoom("g7")) === false);

    const revoked = io.revokeUserFromGroup("u1", "g7");
    ok("facade exposes revokeUserFromGroup", Array.isArray(revoked));
    ok("getIO without a bus is still callable (lazy, no connection opened)", typeof getIO().to === "function");
    setRealtimeBus(null);
  }

  // ---- delivery REPORTING + capability (never a silent success) ----
  {
    const bus = createRealtimeBus({});
    const local = await bus.publishWithStatus({ event: "x", payload: {}, rooms: ["room:none"] });
    ok("publishWithStatus reports zero local delivery", local.delivered === 0);
    ok("publishWithStatus reports cross-instance UNAVAILABLE by default", local.crossInstance === false);
    ok("isCrossInstance is false without a publisher", bus.isCrossInstance() === false);
    ok("subscribed() is false until a connection-serving instance subscribes", bus.subscribed() === false);
    bus.markSubscribed();
    ok("markSubscribed flips the subscription flag", bus.subscribed() === true);

    // With a publisher attached, cross-instance capability is reported as true.
    const bus2 = createRealtimeBus({ publisher: { publish: async () => 1 } });
    ok("isCrossInstance is true once a publisher is attached", bus2.isCrossInstance() === true);
  }

  {
    const { describeDelivery } = await import("../../src/lib/server/socket.js");
    const busLike = describeDelivery({ delivered: 2, crossInstance: true });
    ok(
      "describeDelivery maps a bus result",
      busLike.transport === "bus" &&
        busLike.persisted === true &&
        busLike.publishAccepted === true &&
        busLike.crossInstance === true &&
        busLike.receiverAck === false
    );
    const ioLike = describeDelivery({}); // Socket.IO returns an object
    ok("describeDelivery maps a Socket.IO result", ioLike.transport === "socketio" && ioLike.publishAccepted === true);
    ok("Socket.IO cross-instance is derived from deployment config", ioLike.crossInstance === false);
    const none = describeDelivery(undefined);
    ok("describeDelivery reports NO publish when there was none", none.publishAccepted === false);
    ok("delivery never claims receiver acknowledgement", none.receiverAck === false && ioLike.receiverAck === false);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY realtime.core: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

