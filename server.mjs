import { createServer } from "node:http";
import nextApp from "next";
import { Server as SocketIOServer } from "socket.io";

import { getDB } from "./src/lib/server/db.js";
import { getAdminAuth } from "./src/lib/server/firebase-admin.js";
import { setIO } from "./src/lib/server/socket.js";

const dev =
  process.env.NODE_ENV !== "production" &&
  !process.argv.includes("--production");

process.env.NODE_ENV = dev ? "development" : "production";

const hostname = process.env.HOSTNAME || "localhost";
const port = parseInt(process.env.PORT || "3000", 10);

const app = nextApp({ dev, hostname, port });
const handle = app.getRequestHandler();

// Tracks every connected socket per user id.
const userSocketMap = new Map();

app.prepare().then(async () => {
  const httpServer = createServer((req, res) => {
    handle(req, res);
  });

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: process.env.CLIENT_URL || true,
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  // Optional cross-process fan-out: when enabled, all app instances share rooms
  // through Redis, so a separate worker (via the Redis emitter) can deliver
  // results to sockets on ANY instance. DB-backed reconnect recovery remains the
  // durable fallback (Redis Pub/Sub alone is not durable delivery).
  // NOTE: if HTTP polling stays enabled with >1 instance, use sticky sessions.
  if (process.env.REDIS_URL && process.env.SOCKET_REDIS === "1") {
    try {
      const { createClient } = await import("redis");
      const { createAdapter } = await import("@socket.io/redis-adapter");
      const pubClient = createClient({ url: process.env.REDIS_URL });
      const subClient = pubClient.duplicate();
      await Promise.all([pubClient.connect(), subClient.connect()]);
      io.adapter(createAdapter(pubClient, subClient));
      console.log("Socket.IO Redis adapter enabled");
    } catch (error) {
      console.error(
        "Socket.IO Redis adapter unavailable:",
        error.code || error.message
      );
    }
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;

      if (!token || typeof token !== "string") {
        return next(new Error("Authentication required"));
      }

      const decodedToken = await getAdminAuth().verifyIdToken(
        token,
        true
      );

      const user = await (await getDB())
        .collection("users")
        .findOne({ firebaseUid: decodedToken.uid });

      if (!user) {
        return next(new Error("User not found"));
      }

      socket.data.userId = user._id.toString();
      next();
    } catch (error) {
      console.error(
        "Socket authentication failed:",
        error.code || error.message
      );
      next(new Error("Unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.data.userId;

    socket.join(`user:${userId}`);

    console.log("User connected:", userId);
    console.log("Socket ID:", socket.id);

    const socketIds = userSocketMap.get(userId) || new Set();

    socketIds.add(socket.id);
    userSocketMap.set(userId, socketIds);

    socket.on("disconnect", () => {
      console.log("User disconnected:", userId);

      const ids = userSocketMap.get(userId);

      if (ids) {
        ids.delete(socket.id);
        if (ids.size === 0) {
          userSocketMap.delete(userId);
        }
      }
    });
  });

  // Share the Socket.IO server with the Next.js Route Handlers.
  setIO(io);

  httpServer.once("error", (error) => {
    console.error(error);
    process.exit(1);
  });

  httpServer.listen(port, () => {
    console.log(
      `> KKI Smart Connects ready on http://${hostname}:${port}`
    );
  });
});
