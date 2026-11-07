// Shared, server-side image validation + safe Cloudinary delivery helpers.
// Pure and dependency-free (no secrets): reused by profile and message uploads.
import { IMAGE_MAX_BYTES } from "../shared/limits.js";

// One shared value (exactly 4,000,000 bytes) for client AND server.
export const MESSAGE_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES;
export const PROFILE_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES;

export const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
export const ALLOWED_IMAGE_LABEL = "JPEG, PNG, or WebP";

// Magic-byte sniffing: validate the ACTUAL content, never the filename/MIME.
// SVG (image/svg+xml) and everything else returns null -> rejected.
export const detectImageType = (buffer) => {
  if (!buffer || buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
};

// Returns { ok, type, reason }. reason ∈ empty | too_large | unsupported.
export const validateImageBuffer = (
  buffer,
  { maxBytes = MESSAGE_IMAGE_MAX_BYTES } = {}
) => {
  if (!buffer || buffer.length === 0) {
    return { ok: false, reason: "empty", type: null };
  }
  if (buffer.length > maxBytes) {
    return { ok: false, reason: "too_large", type: null };
  }
  const type = detectImageType(buffer);
  if (!type || !ALLOWED_IMAGE_TYPES.has(type)) {
    return { ok: false, reason: "unsupported", type: null };
  }
  return { ok: true, type, reason: null };
};

// Insert a Cloudinary transformation into a delivery URL, touching only the
// /upload/ segment so the asset id/version stays intact.
export const withTransform = (secureUrl, transform) => {
  if (typeof secureUrl !== "string" || !secureUrl.includes("/upload/")) {
    return secureUrl;
  }
  return secureUrl.replace("/upload/", `/upload/${transform}/`);
};

export const buildThumbnailUrl = (secureUrl) =>
  withTransform(secureUrl, "f_auto,q_auto,c_limit,w_480");

export const buildDisplayUrl = (secureUrl) =>
  withTransform(secureUrl, "f_auto,q_auto,c_limit,w_1024");

// Keep ONLY safe, necessary fields; drop original filename and metadata.
export const sanitizeImageAsset = (result = {}) => ({
  url: buildDisplayUrl(result.secure_url),
  thumbnailUrl: buildThumbnailUrl(result.secure_url),
  publicId: result.public_id ?? null,
  width: result.width ?? null,
  height: result.height ?? null,
  format: result.format ?? null,
  bytes: result.bytes ?? null,
});
