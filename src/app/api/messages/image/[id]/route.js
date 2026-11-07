import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { getIO } from "@/lib/server/socket";
import { isCloudinaryConfigured } from "@/lib/server/cloudinary";
import { sendImageMessage, validateImageForm } from "@/lib/server/message-image";
import { IMAGE_MAX_MB, MULTIPART_MAX_BYTES } from "@/lib/shared/limits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/messages/image/[id]  (multipart: image file + optional clientId)
export async function POST(request, { params }) {
  try {
    const { id: receiverId } = await params;
    if (!receiverId || !ObjectId.isValid(receiverId)) {
      throw new ApiError(400, "Invalid receiver ID.");
    }

    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    const db = await getDB();
    const users = db.collection("users");

    const currentUser = await users.findOne({ firebaseUid });
    if (!currentUser) throw new ApiError(404, "User not found.");

    const receiver = await users.findOne({ _id: new ObjectId(receiverId) });
    if (!receiver) throw new ApiError(404, "Receiver not found.");

    if (!isCloudinaryConfigured) {
      throw new ApiError(500, "Image storage is not configured.");
    }

    // Bound the WHOLE request before parsing the multipart body.
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MULTIPART_MAX_BYTES) {
      throw new ApiError(
        413,
        `Upload is too large. Keep the image under ${IMAGE_MAX_MB} MB.`
      );
    }

    const form = await request.formData().catch(() => null);
    const { file, clientId } = validateImageForm(form);

    const { message, duplicate } = await sendImageMessage({
      db,
      senderId: currentUser._id,
      receiverId,
      file,
      clientId,
      emit: (saved) => {
        // Participant-only delivery, identical to the text path.
        getIO()
          ?.to([`user:${saved.receiverId}`, `user:${saved.senderId}`])
          .emit("newMessage", saved);
      },
    });

    return json(
      {
        success: true,
        message: duplicate ? "Image already sent." : "Image sent successfully.",
        data: message,
      },
      duplicate ? 200 : 201
    );
  } catch (error) {
    return handleApiError(error);
  }
}
