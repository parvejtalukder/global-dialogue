import {
  applicationDefault,
  cert,
  getApps,
  initializeApp,
} from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// ---------------------------------------------------------------------------
// Firebase Admin credential loading.
//
// Recurring Vercel `ENOENT` root cause: when FIREBASE_SERVICE_ACCOUNT_JSON is
// absent, Application Default Credentials try to READ a FILE (the path in
// GOOGLE_APPLICATION_CREDENTIALS, e.g. ./serviceAccountKey.json). That file
// exists locally but is NOT deployed, so the read throws ENOENT. Fix: supply the
// credential VALUE via FIREBASE_SERVICE_ACCOUNT_JSON (server-only). ADC is kept
// only as a LOCAL development fallback. NOTE: GOOGLE_APPLICATION_CREDENTIALS
// expects a FILE PATH, not JSON.
//
// This module NEVER logs the credential JSON, the private key, file contents, or
// raw credential errors. Failures become a typed config error that the auth layer
// maps to a sanitized 503 (never a false "invalid token").
// ---------------------------------------------------------------------------

// Sanitized, typed configuration error. Carries only a stable code + a safe
// message — never the credential value or provider internals.
export class FirebaseConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FirebaseConfigError";
    this.code = code;
    this.isConfigError = true;
  }
}

export const FIREBASE_CONFIG_ERROR_CODES = new Set([
  "firebase_config_invalid_json",
  "firebase_config_invalid_shape",
  "firebase_config_wrong_type",
  "firebase_config_missing_field",
]);

const REQUIRED_ACCOUNT_FIELDS = ["project_id", "client_email", "private_key"];

// JSON.parse already converts "\n" escapes into real newlines; this also repairs
// values that arrive double-escaped ("\\n") or with literal CRLF so `cert()` can
// sign correctly no matter how the value was set.
export const normalizePrivateKey = (key) =>
  typeof key === "string"
    ? key.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n")
    : key;

// Parse + validate a service-account JSON string. Throws FirebaseConfigError
// (never falls back to file credentials) when present-but-invalid.
export const parseServiceAccount = (raw) => {
  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    throw new FirebaseConfigError(
      "firebase_config_invalid_json",
      "Firebase service-account configuration is not valid JSON."
    );
  }
  if (!account || typeof account !== "object" || Array.isArray(account)) {
    throw new FirebaseConfigError(
      "firebase_config_invalid_shape",
      "Firebase service-account configuration must be a JSON object."
    );
  }
  if (account.type !== "service_account") {
    throw new FirebaseConfigError(
      "firebase_config_wrong_type",
      'Firebase service-account configuration must have type "service_account".'
    );
  }
  for (const field of REQUIRED_ACCOUNT_FIELDS) {
    if (typeof account[field] !== "string" || account[field].trim() === "") {
      throw new FirebaseConfigError(
        "firebase_config_missing_field",
        `Firebase service-account configuration is missing a required field: ${field}.`
      );
    }
  }
  return { ...account, private_key: normalizePrivateKey(account.private_key) };
};

// Build the Admin helpers around injectable firebase modules + env, so the
// credential logic is testable WITHOUT a network or real credentials.
export const createFirebaseAdmin = (firebase, env = process.env) => {
  const getAppsFn = firebase.getApps;
  const initApp = firebase.initializeApp;
  const certFn = firebase.cert;
  const adcFn = firebase.applicationDefault;
  const getAuthFn = firebase.getAuth;

  const resolveCredential = () => {
    const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON;
    // Absent OR blank => LOCAL development: Application Default Credentials.
    if (typeof raw !== "string" || raw.trim() === "") {
      return adcFn();
    }
    // Present => it MUST be valid. Never silently fall back to file credentials.
    return certFn(parseServiceAccount(raw));
  };

  const getFirebaseApp = () => {
    // Lazy init + reuse: any already-initialized Admin app is reused as-is.
    const existing = getAppsFn();
    if (existing.length) return existing[0];
    return initApp({ credential: resolveCredential() });
  };

  return { getFirebaseApp, getAdminAuth: () => getAuthFn(getFirebaseApp()) };
};

const defaultFirebase = () => ({
  getApps,
  initializeApp,
  cert,
  applicationDefault,
  getAuth,
});

const singleton = createFirebaseAdmin(defaultFirebase());

export const getAdminAuth = () => singleton.getAdminAuth();
