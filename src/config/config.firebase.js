import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth } from "firebase/auth";

// PUBLIC Firebase web config (NEXT_PUBLIC_*). These values are shipped to the browser by
// design and are NOT secrets (see .env.example) - but they must ALSO exist while `next build`
// runs: the root layout imports AuthProvider, AuthProvider imports this module, and every
// statically prerendered page evaluates it. `getAuth()` THROWS "auth/invalid-api-key" for an
// empty key, which aborted the whole CI build (Azure pipeline run #20261113.1 - CI has no
// `.env`, correctly, because it is gitignored).
//
// So the SDK is initialized ONLY when a usable config is present. A build without the
// variables still succeeds, the missing NAMES are reported (never the values), and the app
// degrades to "sign-in unavailable" with a readable error instead of a build failure.
const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FB_apiKey,
  authDomain: process.env.NEXT_PUBLIC_FB_authDomain,
  projectId: process.env.NEXT_PUBLIC_FB_projectId,
  storageBucket: process.env.NEXT_PUBLIC_FB_storageBucket,
  messagingSenderId: process.env.NEXT_PUBLIC_FB_messagingSenderId,
  appId: process.env.NEXT_PUBLIC_FB_appId,
};

// The four fields a sign-in request cannot work without: apiKey/authDomain reach the
// Identity Toolkit, projectId/appId identify this app to it. storageBucket and
// messagingSenderId stay optional.
export const REQUIRED_FIREBASE_KEYS = [
  "NEXT_PUBLIC_FB_apiKey",
  "NEXT_PUBLIC_FB_authDomain",
  "NEXT_PUBLIC_FB_projectId",
  "NEXT_PUBLIC_FB_appId",
];

const firebaseValues = {
  NEXT_PUBLIC_FB_apiKey: firebaseConfig.apiKey,
  NEXT_PUBLIC_FB_authDomain: firebaseConfig.authDomain,
  NEXT_PUBLIC_FB_projectId: firebaseConfig.projectId,
  NEXT_PUBLIC_FB_appId: firebaseConfig.appId,
};

// A value counts as PRESENT only when it is non-blank AND not an unexpanded CI reference
// (`$(NAME)` from Azure Pipelines, `${NAME}` from other CI systems). A pipeline that forwards
// an undefined variable passes that literal text through, which would otherwise look
// "configured" and only fail later as a confusing runtime auth error.
const isUsable = (value) => {
  const text = String(value ?? "").trim();
  if (!text) return false;
  return !/^\$[({][^)}]*[)}]$/.test(text);
};

// NAMES of the missing/unusable keys only - never the values.
export const missingFirebaseKeys = REQUIRED_FIREBASE_KEYS.filter(
  (key) => !isUsable(firebaseValues[key])
);

export const firebaseConfigured = missingFirebaseKeys.length === 0;

let app = null;
let auth = null;

if (firebaseConfigured) {
  // Reuse the default app when it already exists (dev HMR / StrictMode double evaluation)
  // rather than initializing a second one.
  app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  auth = getAuth(app);
} else {
  // Reported where it is actually observable: the browser console and the sign-in error the
  // UI shows. Build workers swallow this output, so `azure-pipelines.yml` re-checks the same
  // keys in the pipeline itself and raises a pipeline warning instead. The build deliberately
  // continues: an artifact without browser config is deployable, one that cannot build is not.

  console.warn(
    "[firebase] Firebase client configuration is incomplete (missing: " +
      missingFirebaseKeys.join(", ") +
      "). Sign-in stays unavailable until the NEXT_PUBLIC_FB_* variables exist at BUILD time."
  );
}

export { app, auth };
export default app;
