// Shared provider error codes (kept separate so both the batch and the streaming
// translation paths agree without a circular import).
export const STREAM_UNSUPPORTED_CODE = "provider_stream_unsupported";
export const SUPERSEDED_CODE = "translate_superseded";

export const providerError = (code, message, status) => {
  const error = new Error(message);
  error.code = code;
  if (status) error.status = status;
  return error;
};
