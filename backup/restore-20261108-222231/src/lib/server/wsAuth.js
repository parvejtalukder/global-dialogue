// Authenticate a raw-WebSocket (Vercel) connection. The Firebase ID token is
// verified server-side and the AUTHORITATIVE user document is loaded, mirroring
// the Socket.IO handshake auth in server.mjs so both transports agree.
import { getAdminAuth } from "./firebase-admin.js";
import { getDB } from "./db.js";
import { ApiError } from "./http.js";

export const authenticateIdToken = async (token) => {
  if (!token || typeof token !== "string") {
    throw new ApiError(401, "Authentication required.");
  }
  const decoded = await getAdminAuth().verifyIdToken(token, true);
  const user = await (await getDB()).collection("users").findOne({ firebaseUid: decoded.uid });
  if (!user) throw new ApiError(401, "User not found.");
  return user;
};
