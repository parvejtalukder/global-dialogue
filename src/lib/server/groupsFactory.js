// Wires the group service to the real dependencies (DB, translator, Socket.IO and the
// shared provider gate).
//
// NO GROUP RATE LIMITING: the per-action sliding windows (join/hand/floor/update/history)
// and their Redis-backed shared variant were REMOVED by product decision, so no group
// interaction can ever answer 429 and every action executes immediately. Abuse protection
// for these endpoints, if it is ever needed again, belongs at the platform edge
// (reverse proxy / WAF) rather than inside the room workflow.
import { getDB } from "./db.js";
import { translateMany, translateText } from "./translate.js";
import { getIO } from "./socket.js";
import { createGroupService } from "./groups.js";
import { makeBatchTranslationRunner, makeTranslationRunner } from "./translationPath.js";
import { uploadMessageImage, destroyMessageImage } from "./message-image.js";

const runTranslation = makeTranslationRunner({ translateText });
// ONE provider request per spoken snapshot, behind the same shared global gate.
const runTranslationMany = makeBatchTranslationRunner({ translateMany });

const GROUP_SERVICE_KEY = "__kkiGlobalDialogueGroupService";

const buildGroupService = () =>
  createGroupService({
    getDB,
    translateText,
    // Batched multilingual delivery: one Azure call for every target language in the room.
    translateMany,
    getIO,
    runTranslation,
    runTranslationMany,
    // Live snapshots emit native text immediately; translation continues off the HTTP path.
    awaitLiveTranslations: false,
    // Group images reuse the DM uploader/destroyer so both products share ONE
    // validation + Cloudinary contract (`kki/messages`, metadata stripped).
    uploadImage: uploadMessageImage,
    destroyImage: destroyMessageImage,
    // Media plane eviction. Imported LAZILY: meetingFactory statically imports this module
    // (for the shared membership guards), so a static import here would be a cycle.
    revokeMeetingParticipant: async ({ groupId, userId }) => {
      const { meetingService } = await import("./meetingFactory.js");
      return meetingService().revokeParticipant({ groupId, userId });
    },
    // Official mode is enforced at the SFU too (microphone revoked for non-floor participants).
    // Imported LAZILY for the same reason as the eviction above: meetingFactory imports this
    // module statically.
    syncOfficialModeMedia: async (args) => {
      const { meetingService } = await import("./meetingFactory.js");
      return meetingService().syncOfficialMode(args);
    },
    // One-tap "Mute all guests": revoke every guest microphone at the SFU. Lazy import, same
    // reason as above.
    muteAllMeetingParticipants: async (args) => {
      const { meetingService } = await import("./meetingFactory.js");
      return meetingService().muteAllGuests(args);
    },
    allowGuestMeetingParticipants: async (args) => {
      const { meetingService } = await import("./meetingFactory.js");
      return meetingService().allowGuestMics(args);
    },
  });

// Process/module singleton so the 20s room-language cache and 15s officialMode cache
// survive across requests. `globalThis` keeps the same instance through Next.js HMR.
export const groupService = () => {
  if (!globalThis[GROUP_SERVICE_KEY]) {
    globalThis[GROUP_SERVICE_KEY] = buildGroupService();
  }
  return globalThis[GROUP_SERVICE_KEY];
};
