// Message image sending: authentication-agnostic orchestration with injected
// dependencies so it is fully unit-testable without Cloudinary or a database.
// The route supplies the real uploader/destroy/emit; tests supply mocks.
import { ObjectId } from "mongodb";
import { cloudinary, isCloudinaryConfigured } from "./cloudinary.js";
import { ApiError } from "./http.js";
import {
  MESSAGE_IMAGE_MAX_BYTES,
  validateImageBuffer,
  sanitizeImageAsset,
  ALLOWED_IMAGE_LABEL,
} from "./image.js";
import { IMAGE_MAX_MB, MULTIPART_MAX_BYTES } from "../shared/limits.js";

export const MESSAGE_IMAGE_FOLDER = "kki/messages";

// Real Cloudinary uploader for message images. Metadata is NOT forwarded
// (no EXIF/GPS); delivery URLs are derived with safe transformations.
export const uploadMessageImage = (buffer, { folder = MESSAGE_IMAGE_FOLDER } = {}) =>
  new Promise((resolve, reject) => {
    if (!isCloudinaryConfigured) {
      return reject(new Error("Image storage is not configured."));
    }
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        image_metadata: false,
        overwrite: false,
        unique_filename: true,
      },
      (error, result) => {
        if (error || !result?.secure_url) {
          return reject(error || new Error("Cloudinary upload failed."));
        }
        resolve(sanitizeImageAsset(result));
      }
    );
    stream.end(buffer);
  });

// Ownership-safe cleanup: destroys ONLY the exact asset this upload created.
export const destroyMessageImage = async (publicId) => {
  if (!publicId || !isCloudinaryConfigured) return;
  try {
    await cloudinary.uploader.destroy(publicId);
  } catch {
    // best-effort; never touch any other asset
  }
};

export const MAX_IMAGE_MB = IMAGE_MAX_MB;

// Bound the WHOLE multipart payload and reject unexpected files/fields: the
// per-file limit alone does not bound the entire request.
export function validateImageForm(formData, options = {}) {
  const {
    maxTotalBytes = MULTIPART_MAX_BYTES,
    allowedFields = ["image", "clientId"],
    fileField = "image",
  } = options;

  if (!formData || typeof formData.entries !== "function") {
    throw new ApiError(400, "Invalid form data.");
  }

  const allowed = new Set(allowedFields);
  let file = null;
  let clientId = null;
  let total = 0;

  for (const [key, value] of formData.entries()) {
    if (!allowed.has(key)) throw new ApiError(400, "Unexpected form field.");

    const isFile =
      value && typeof value === "object" && typeof value.arrayBuffer === "function";
    if (isFile) {
      if (key !== fileField) throw new ApiError(400, "Unexpected file field.");
      if (file) throw new ApiError(400, "Only one image file is allowed.");
      file = value;
      total += Number(value.size) || 0;
    } else {
      if (key === "clientId") clientId = String(value);
      total += typeof value === "string" ? value.length : 0;
    }
  }

  if (!file) throw new ApiError(400, "Image file is required.");
  if (total > maxTotalBytes) {
    throw new ApiError(
      413,
      `Upload is too large. Keep the image under ${IMAGE_MAX_MB} MB.`
    );
  }
  return { file, clientId };
}

export async function sendImageMessage({
  db,
  senderId,
  receiverId,
  file,
  clientId = null,
  upload = uploadMessageImage,
  destroy = destroyMessageImage,
  emit = null,
  now = () => new Date(),
}) {
  // Authorization is enforced upstream (verifyFirebaseToken); this is defence in
  // depth so the service can never write without a resolved sender.
  if (!senderId) throw new ApiError(401, "Authentication required.");
  if (!receiverId || !ObjectId.isValid(receiverId)) {
    throw new ApiError(400, "Invalid receiver ID.");
  }
  if (String(senderId) === String(receiverId)) {
    throw new ApiError(400, "You cannot send an image to yourself.");
  }
  if (!file || typeof file === "string") {
    throw new ApiError(400, "Image file is required.");
  }

  const messages = db.collection("messages");

  // Idempotency: a duplicate submit for the same client id returns the original
  // message and never uploads or inserts twice.
  if (clientId) {
    const existing = await messages.findOne({
      senderId,
      "imageMessage.clientId": clientId,
    });
    if (existing) return { message: existing, duplicate: true };
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const check = validateImageBuffer(buffer, { maxBytes: MESSAGE_IMAGE_MAX_BYTES });
  if (!check.ok) {
    if (check.reason === "too_large") {
      throw new ApiError(413, `Image must be ${MAX_IMAGE_MB} MB or smaller.`);
    }
    throw new ApiError(400, `Only ${ALLOWED_IMAGE_LABEL} images are allowed.`);
  }

  let asset;
  try {
    asset = await upload(buffer, { type: check.type });
  } catch {
    throw new ApiError(502, "Image upload failed. Please try again.");
  }
  if (!asset || !asset.url) {
    throw new ApiError(502, "Image upload failed. Please try again.");
  }

  const ts = now();
  const newMessage = {
    senderId,
    receiverId: new ObjectId(receiverId),
    textMessage: null, // images are never sent to translation
    imageMessage: { ...asset, clientId: clientId || null },
    createdAt: ts,
    updatedAt: ts,
  };

  let insertedId;
  try {
    const result = await messages.insertOne(newMessage);
    insertedId = result.insertedId;
  } catch {
    // Persist failed AFTER upload -> clean up EXACTLY the owned asset.
    await destroy(asset.publicId);
    throw new ApiError(500, "Could not save the image message.");
  }

  const saved = {
    ...newMessage,
    _id: insertedId.toString(),
    senderId: String(newMessage.senderId),
    receiverId: String(newMessage.receiverId),
  };

  if (typeof emit === "function") {
    try {
      await emit(saved);
    } catch {
      // emit is best-effort; history remains the durable source of truth
    }
  }

  return { message: saved, duplicate: false };
}
