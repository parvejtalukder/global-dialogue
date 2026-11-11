export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export const json = (data, status = 200) => Response.json(data, { status });

export const handleApiError = (error) => {
  if (error instanceof ApiError) {
    return json({ success: false, message: error.message }, error.status);
  }

  console.error("API error:", error);

  return json(
    { success: false, message: "Internal server error." },
    500
  );
};
