import {
  applicationDefault,
  getApps,
  initializeApp,
} from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// Initialize lazily so environment variables (GOOGLE_APPLICATION_CREDENTIALS)
// are loaded before the default credential is resolved.
const getFirebaseApp = () =>
  getApps().length > 0
    ? getApps()[0]
    : initializeApp({ credential: applicationDefault() });

export const getAdminAuth = () => getAuth(getFirebaseApp());
