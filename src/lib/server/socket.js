// The Socket.IO server is created by the custom server (server.mjs) and shared
// with the Next.js Route Handlers through the Node global, since both run in
// the same process.
const IO_KEY = "__kkiSmartConnectsIO";

export const setIO = (io) => {
  globalThis[IO_KEY] = io;
};

export const getIO = () => globalThis[IO_KEY] ?? null;
