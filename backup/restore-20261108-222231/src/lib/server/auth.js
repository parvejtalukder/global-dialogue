import { getAdminAuth } from "./firebase-admin.js";
import { ApiError } from "./http.js";

// Firebase Admin error codes that indicate a SERVER-side configuration/credential
// problem (missing service account, unreadable file, unreachable Google, invalid
// credential) — NOT an invalid user token.
const CONFIG_ERROR_CODES = new Set([
  "app/invalid-credential",
  "app/no-app",
  "app/network-error",
  "auth/invalid-credential",
  "auth/insufficient-permission",
  "auth/network-request-failed",
  "firebase_config_invalid_json",
  "firebase_config_invalid_shape",
  "firebase_config_wrong_type",
  "firebase_config_missing_field",
]);

// Classify WITHOUT ever logging the error value (it may embed a file path). A
// nested `cause` (google-auth-library) is inspected too.
export const isFirebaseConfigError = (error) => {
  if (!error) return false;
  if (error.isConfigError === true) return true;
  const code = error.code;
  if (typeof code === "string") {
    if (CONFIG_ERROR_CODES.has(code)) return true;
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return true;
  }
  if (error.cause && isFirebaseConfigError(error.cause)) return true;
  const message = typeof error.message === "string" ? error.message : "";
  return /ENOENT|no such file|default credentials|invalid_grant|invalid_credential/i.test(
    message
  );
};

// Log ONLY a stable code — never the message, credential JSON, private key, or
// file contents.
const safeErrorCode = (error) =>
  error && typeof error.code === "string" ? error.code : "token_or_config_error";

// A configuration/credential failure is the SERVER's problem: return a sanitized
// 503, never a false 401 "invalid token".
const asConfigError = (error, logger) => {
  logger.error("Firebase Admin configuration error:", safeErrorCode(error));
  return new ApiError(503, "Authentication service is temporarily unavailable.");
};

// Build a verifier around an injectable Admin-auth getter so the classification
// logic is testable offline.
export const createVerifyFirebaseToken = ({ getAdminAuth: getAdminAuthFn, logger = console } = {}) => {
  // Equivalent of the Express `verifyFirebaseToken` middleware.
  return async (request) => {
    const authorization = request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      throw new ApiError(401, "Authentication required.");
    }

    const token = authorization.slice(7);

    // 1) Resolve the Admin app. A missing/invalid credential surfaces HERE or on
    //    first use; it must NOT be reported as an invalid token.
    let adminAuth;
    try {
      adminAuth = getAdminAuthFn();
    } catch (error) {
      throw asConfigError(error, logger);
    }

    // 2) Verify the user token. Only a genuine token problem becomes a 401.
    try {
      return await adminAuth.verifyIdToken(token);
    } catch (error) {
      if (isFirebaseConfigError(error)) {
        throw asConfigError(error, logger);
      }
      logger.warn("Firebase token verification failed:", safeErrorCode(error));
      throw new ApiError(401, "Invalid or expired token.");
    }
  };
};

export const verifyFirebaseToken = createVerifyFirebaseToken({ getAdminAuth });
