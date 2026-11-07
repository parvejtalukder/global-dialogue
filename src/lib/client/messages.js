// Client-safe message helpers (no server imports). Shared by the chat hook and
// render components so history/socket de-duplication stays consistent.

export const uniqueMessages = (previous, incoming) => {
  const incomingId = String(incoming?._id ?? "");
  if (!incomingId) return previous;
  const alreadyExists = previous.some(
    (message) => String(message._id) === incomingId
  );
  if (alreadyExists) return previous;
  return [...previous, incoming];
};

export const mergeMessages = (history, liveMessages) => {
  const map = new Map();
  for (const message of [...history, ...liveMessages]) {
    const id = String(message?._id ?? "");
    if (id) map.set(id, message);
  }
  return Array.from(map.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
};

// Resolve image sources from either a legacy string or the stored object.
export const resolveImageSources = (message) => {
  const raw = message?.imageMessage;
  if (!raw) return null;
  if (typeof raw === "string") return { thumbnailUrl: raw, url: raw };
  const url = raw.url || raw.secure_url || null;
  if (!url) return null;
  return { thumbnailUrl: raw.thumbnailUrl || url, url };
};
