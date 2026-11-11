// Client realtime transport + bounded DM catch-up (MOCKED; NO network).
import {
  resolveRealtimeConfig,
  buildRealtimeUrl,
  createWsSocket,
  connectionLabel,
  DEFAULT_REALTIME_PATH,
} from "../../src/lib/client/realtimeSocket.js";
import {
  buildCatchupFilter,
  listMissedMessages,
  publicCatchupMessage,
  MAX_CATCHUP,
} from "../../src/lib/server/messageUpdates.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

class FakeWS {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWS.last = this;
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

const main = async () => {
  // ---- config / URL ----
  ok("default transport is socket.io (local behaviour preserved)", resolveRealtimeConfig({}).transport === "socketio");
  ok("ws transport is opt-in", resolveRealtimeConfig({ NEXT_PUBLIC_REALTIME_TRANSPORT: "ws" }).transport === "ws");
  ok("default path is the realtime endpoint", resolveRealtimeConfig({}).path === DEFAULT_REALTIME_PATH);
  ok("origin is taken from NEXT_PUBLIC_SOCKET_URL", resolveRealtimeConfig({ NEXT_PUBLIC_SOCKET_URL: "https://api.example.com" }).origin === "https://api.example.com");

  const url = buildRealtimeUrl(
    { origin: "wss://api.example.com", path: DEFAULT_REALTIME_PATH },
    "TOKEN123",
    undefined
  );
  ok("ws origin is converted to an https base", url.startsWith("https://api.example.com/api/realtime"));
  ok("token is passed as a query param", url.includes("token=TOKEN123"));

  const url2 = buildRealtimeUrl({ origin: "", path: DEFAULT_REALTIME_PATH }, "T2", {
    protocol: "https:",
    host: "app.example.com",
  });
  ok("falls back to the page origin when none is configured", url2.startsWith("https://app.example.com/api/realtime"));

  // ---- ws adapter (Socket.IO-compatible surface) ----
  {
    const events = [];
    const s = createWsSocket({ url, WebSocketImpl: FakeWS });
    const onConnect = () => events.push("connect");
    s.on("connect", onConnect);
    s.on("groupTurn", (p) => events.push(`turn:${p.turnId}`));
    s.on("disconnect", () => events.push("disconnect"));

    FakeWS.last.open();
    ok("adapter emits connect on open", events.includes("connect"));
    ok("adapter reports connected=true when open", s.connected === true);

    s.emit("group:join", { groupId: "g1" });
    ok(
      "emit sends {type, ...payload} over the socket",
      JSON.parse(FakeWS.last.sent.at(-1)).type === "group:join" &&
        JSON.parse(FakeWS.last.sent.at(-1)).groupId === "g1"
    );

    FakeWS.last.receive({ event: "groupTurn", payload: { turnId: 7 } });
    ok("incoming {event,payload} frames are dispatched to handlers", events.includes("turn:7"));

    const extra = (p) => events.push(`extra:${p.turnId}`);
    s.on("groupTurn", extra);
    FakeWS.last.receive({ event: "groupTurn", payload: { turnId: 8 } });
    ok("multiple handlers receive the same event", events.includes("turn:8") && events.includes("extra:8"));

    s.off("groupTurn", extra);
    FakeWS.last.receive({ event: "groupTurn", payload: { turnId: 9 } });
    ok("off() unregisters ONLY that handler", !events.includes("extra:9") && events.includes("turn:9"));

    FakeWS.last.receive({ event: "groupJoinRequest", payload: {} });
    ok("unknown events are ignored without throwing", true);

    s.disconnect();
    ok("disconnect closes the socket and emits disconnect", events.includes("disconnect"));
  }

  // ---- status labels ----
  ok("connected label", connectionLabel("connected") === "Connected");
  ok("reconnecting label", connectionLabel("reconnecting") === "Reconnecting…");
  ok("offline label", connectionLabel("offline") === "Offline");
  ok("unknown status falls back to Connecting", connectionLabel("weird") === "Connecting…");

  // ---- bounded DM catch-up ----
  {
    const f = buildCatchupFilter({ userId: "u1", since: "2024-01-01T00:00:00.000Z" });
    ok("catch-up is participant-only (sender OR receiver)", Array.isArray(f.$or) && f.$or.length === 2 && f.$or[0].senderId === "u1");
    ok("catch-up uses a strict updatedAt cursor", f.updatedAt.$gt instanceof Date);
    const f0 = buildCatchupFilter({ userId: "u1", since: null });
    ok("a missing cursor starts from epoch (bounded by limit)", f0.updatedAt.$gt.getTime() === 0);

    // Tie-breaker: same-timestamp boundary must not lose an update.
    const fTie = buildCatchupFilter({ userId: "u1", since: "2024-01-01T00:00:00.000Z", sinceId: "abc" });
    const tieOr = fTie.$and?.[1]?.$or ?? [];
    ok(
      "a same-timestamp tie-breaker on _id is applied",
      Array.isArray(fTie.$and) && tieOr.some((c) => c.updatedAt instanceof Date && c._id?.$gt === "abc")
    );
  }

  {
    const captured = {};
    const fakeDb = {
      collection: () => ({
        find: (filter) => {
          captured.filter = filter;
          return {
            sort() {
              return this;
            },
            limit(n) {
              captured.limit = n;
              return this;
            },
            async toArray() {
              return [{ _id: "m1" }];
            },
          };
        },
      }),
    };
    const { rows, limit } = await listMissedMessages({ db: fakeDb, userId: "u1", since: null, limit: 5000 });
    ok("catch-up limit is clamped to the maximum", limit === MAX_CATCHUP && captured.limit === MAX_CATCHUP);
    ok("catch-up returns the queried rows", rows.length === 1);
    await listMissedMessages({ db: fakeDb, userId: "u1", since: null, limit: -3 });
    ok("catch-up limit is never below 1", captured.limit >= 1);
  }

  {
    const shaped = publicCatchupMessage({ _id: 12345, senderId: 999, receiverId: 888, text: "hi" });
    ok("public catch-up shape stringifies ids", shaped._id === "12345" && shaped.senderId === "999" && shaped.receiverId === "888");
    ok("public catch-up keeps the payload fields", shaped.text === "hi");
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY realtime.client: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
