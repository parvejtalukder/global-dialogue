// Limits shared by BOTH client and server. Pure: no imports, no secrets, no
// side effects, so it is safe to import from a client component or a Route
// Handler.
//
// Vercel Functions cap the ENTIRE request body at 4.5 MB, so the image FILE
// limit must be strictly smaller than that whole-request budget.
export const IMAGE_MAX_BYTES = 4_000_000; // exactly 4,000,000 bytes
export const IMAGE_MAX_MB = 4;
export const IMAGE_SIZE_ERROR = `Image must be ${IMAGE_MAX_MB} MB or smaller.`;

// Whole-request (multipart) budget: file + boundaries + small fields, kept
// below Vercel's 4.5 MB body cap.
export const MULTIPART_MAX_BYTES = 4_500_000;
