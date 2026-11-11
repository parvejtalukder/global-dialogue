import { verifyFirebaseToken } from "@/lib/server/auth";
import {
  cloudinary,
  isCloudinaryConfigured,
} from "@/lib/server/cloudinary";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import {
  ALLOWED_IMAGE_TYPES,
  PROFILE_IMAGE_MAX_BYTES,
  detectImageType,
} from "@/lib/server/image";
import { IMAGE_SIZE_ERROR } from "@/lib/shared/limits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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

    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      throw new ApiError(
        400,
        "Only JPEG, PNG, or WebP images are allowed."
      );
    }

    if (file.size > PROFILE_IMAGE_MAX_BYTES) {
      throw new ApiError(413, IMAGE_SIZE_ERROR);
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
