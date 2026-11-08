// Client realtime transport selection.
//
// The app speaks ONE event vocabulary. Two transports are supported behind a
// Socket.IO-compatible adapter so the existing hooks (useGroups/useChat) work
// unchanged:
//   - "socketio" (DEFAULT): the local custom server (server.mjs). Local behavior
//     is completely preserved.
//   - "ws": the Vercel raw-WebSocket endpoint (/api/realtime) served by
//     @vercel/functions `upgradeWebSocket`. Enabled by
//     NEXT_PUBLIC_REALTIME_TRANSPORT=ws (+ NEXT_PUBLIC_SOCKET_URL / path).
export const DEFAULT_REALTIME_PATH = "/api/realtime";

export const resolveRealtimeConfig = (env = {}) => ({
  transport: env.NEXT_PUBLIC_REALTIME_TRANSPORT === "ws" ? "ws" : "socketio",
  origin: env.NEXT_PUBLIC_SOCKET_URL || "",
  path: env.NEXT_PUBLIC_REALTIME_PATH || DEFAULT_REALTIME_PATH,
});

// Absolute WS URL for the raw endpoint. Accepts an http(s) or ws(s) origin and
// always produces a ws(s) URL with the short-lived ID token as a query param
// (only ever over HTTPS/WSS).
export const buildRealtimeUrl = ({ origin, path }, token, location) => {
  const base = origin || (location ? `${location.protocol}//${location.host}` : "");
  const httpBase = base.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
  const url = new URL(path, httpBase);
  url.searchParams.set("token", token);
  return url.toString();
};

// A minimal, Socket.IO-compatible surface over a raw WebSocket.
export const createWsSocket = ({ url, WebSocketImpl }) => {
  const WS = WebSocketImpl || (typeof window !== "undefined" ? window.WebSocket : undefined);
  const ws = new WS(url);
  const handlers = new Map();
  const fire = (event, payload) => {
    for (const handler of handlers.get(event) || []) {
      try {
        handler(payload);
      } catch {
        // a bad handler must not break the transport
      }
    }
  };
  const api = {
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
      return api;
    },
    off: (event, handler) => {
      handlers.get(event)?.delete(handler);
      return api;
    },
    emit: (event, payload = {}) => {
      try {
        ws.send(JSON.stringify({ type: event, ...payload }));
      } catch {
        // socket not open
      }
    },
    connect: () => {},
    disconnect: () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
    get connected() {
      return ws.readyState === 1;
    },
    ws,
  };
  ws.onopen = () => fire("connect", {});
  ws.onclose = () => fire("disconnect", { reason: "closed" });
  ws.onerror = () => fire("connect_error", { code: "connect_error" });
  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg && msg.event) fire(msg.event, msg.payload);
  };
  return api;
};

// Connection status label for the UI (mobile connection indicator).
export const connectionLabel = (status) => {
  switch (status) {
    case "connected":
      return "Connected";
    case "reconnecting":
      return "Reconnecting…";
    case "offline":
      return "Offline";
    default:
      return "Connecting…";
  }
};
