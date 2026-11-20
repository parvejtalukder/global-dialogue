export class ApiError extends Error {
  constructor(status, message, { retryAfterMs, code } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    // Optional machine-readable reason (e.g. `livekit_not_configured`), so a client can react
    // without parsing prose. Never contains a secret.
    if (code) this.code = String(code);
    // Optional machine-readable cooldown (rate limits), so a client can tell the user HOW
    // LONG to wait instead of leaving them to retry a button that can only fail.
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) this.retryAfterMs = Number(retryAfterMs);
  }
}

export const json = (data, status = 200) => Response.json(data, { status });

export const handleApiError = (error) => {
  if (error instanceof ApiError) {
    return json(
      {
        success: false,
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
      },
      error.status
    );
  }

  console.error("API error:", error);

  return json(
    { success: false, message: "Internal server error." },
    500
  );
};
