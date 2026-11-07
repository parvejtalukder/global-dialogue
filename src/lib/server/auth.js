import { getAdminAuth } from "./firebase-admin.js";
import { ApiError } from "./http.js";

// Equivalent of the Express `verifyFirebaseToken` middleware: resolves the
// decoded Firebase user from the `Authorization: Bearer <token>` header, or
// throws a 401 ApiError.
export const verifyFirebaseToken = async (request) => {
  const authorization = request.headers.get("authorization");

  if (!authorization?.startsWith("Bearer ")) {
    throw new ApiError(401, "Authentication required.");
  }

  try {
    const token = authorization.slice(7);
    return await getAdminAuth().verifyIdToken(token);
  } catch (error) {
    console.error(
      "Firebase token verification failed:",
      error.code || error.message
    );

    throw new ApiError(401, "Invalid or expired token.");
  }
};
