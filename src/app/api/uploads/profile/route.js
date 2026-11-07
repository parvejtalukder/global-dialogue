import { verifyFirebaseToken } from "@/lib/server/auth";
import {
  cloudinary,
  isCloudinaryConfigured,
} from "@/lib/server/cloudinary";
import { ApiError, handleApiError, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const allowedTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const detectImageType = (buffer) => {
  if (!buffer || buffer.length < 12) {
    return null;
  }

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

const uploadToCloudinary = (buffer) => {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "kki/profiles",
        resource_type: "image",
      },
      (error, result) => {
        if (error || !result?.secure_url) {
          return reject(error || new Error("Cloudinary upload failed."));
        }

        resolve(result.secure_url);
      }
    );

    stream.end(buffer);
  });
};

export async function POST(request) {
  try {
    await verifyFirebaseToken(request);

    const formData = await request.formData().catch(() => null);
    const file = formData?.get("image");

    if (!file || typeof file === "string") {
      throw new ApiError(400, "Image file is required.");
    }

    if (!allowedTypes.has(file.type)) {
      throw new ApiError(
        400,
        "Only JPEG, PNG, or WebP images are allowed."
      );
    }

    if (file.size > MAX_IMAGE_BYTES) {
      throw new ApiError(413, "Image must be 5 MB or smaller.");
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    if (!detectImageType(buffer)) {
      throw new ApiError(
        400,
        "File is not a valid JPEG, PNG, or WebP image."
      );
    }

    if (!isCloudinaryConfigured) {
      throw new ApiError(500, "Image storage is not configured.");
    }

    let url;

    try {
      url = await uploadToCloudinary(buffer);
    } catch (error) {
      console.error("Profile photo upload failed:", error);

      throw new ApiError(
        502,
        "Image upload failed. Please try again."
      );
    }

    return json({
      success: true,
      message: "Profile photo uploaded successfully.",
      data: { url },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
