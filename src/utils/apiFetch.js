import { auth } from "@/config/config.firebase";

const API_URL = (process.env.NEXT_PUBLIC_SERVER_URL || "http://localhost:5000/api").replace(/\/$/, "");

export default async function apiFetch(path, options = {}) {
  // `auth` is null when the build had no Firebase client configuration, so this must not
  // throw a TypeError before the "log in" guard below can report it.
  const firebaseUser = auth?.currentUser;

  if (!firebaseUser) {
    throw new Error("You must be logged in to make this request.");
  }

  const token = await firebaseUser.getIdToken();

  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body &&
      !(options.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...options.headers,
    },
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.success === false) {
    // Some platform errors (e.g. Vercel's 413 body-size limit) are not JSON.
    const message =
      data.message ||
      (response.status === 413
        ? "Upload is too large."
        : `Request failed (${response.status})`);
    const error = new Error(message);
    error.status = response.status;
    // Rate limits report how long to wait, so the UI can say so instead of inviting a
    // retry that is guaranteed to fail.
    if (Number.isFinite(data.retryAfterMs)) error.retryAfterMs = Number(data.retryAfterMs);
    throw error;
  }

  return data;
}