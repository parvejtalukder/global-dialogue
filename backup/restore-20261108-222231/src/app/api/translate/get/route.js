import { verifyFirebaseToken } from "@/lib/server/auth";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { translateText } from "@/lib/server/translate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  try {
    await verifyFirebaseToken(request);

    const { searchParams } = new URL(request.url);

    let text = searchParams.get("text");
    let sourceLanguage = searchParams.get("sourceLanguage");
    let targetLanguage = searchParams.get("targetLanguage");

    if (!targetLanguage) {
      const body = await request.json().catch(() => ({}));
      text = body.text ?? text;
      sourceLanguage = body.sourceLanguage ?? sourceLanguage;
      targetLanguage = body.targetLanguage ?? targetLanguage;
    }

    if (!sourceLanguage || !targetLanguage) {
      throw new ApiError(401, "Languages required.");
    }

    const translatedText = await translateText(
      text,
      sourceLanguage,
      targetLanguage
    );

    return json({
      success: true,
      data: {
        originalText: (text ?? "").trim(),
        translatedText,
        sourceLanguage,
        targetLanguage,
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
