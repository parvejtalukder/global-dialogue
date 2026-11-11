// Shared application of an ordinary TEXT translation result. Atomic and guarded
// so duplicates/regressions cannot corrupt state. Reused by the direct path and
// by the queue worker.
export async function applyTextTranslation({
  db,
  emit,
  messageId,
  translatedText,
  status,
  errorCode,
  now = () => new Date(),
}) {
  const col = db.collection("messages");
  const set = { updatedAt: now() };
  const filter = { _id: messageId, "textMessage.translationStatus": "pending" };

  if (status === "done") {
    set["textMessage.translatedText"] = translatedText;
    set["textMessage.translationStatus"] = "done";
  } else {
    // Preserve any prior readable translation; record the failure safely.
    set["textMessage.translationStatus"] = "failed";
    set["textMessage.translationErrorCode"] = errorCode || "unknown";
  }

  const updated = await col.findOneAndUpdate(
    filter,
    { $set: set },
    { returnDocument: "after" }
  );

  if (updated && typeof emit === "function") {
    emit(updated, status);
  }
  return updated;
}
