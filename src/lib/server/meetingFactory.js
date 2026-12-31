// Wires the meeting service to the real dependencies.
//
// `groupsFactory` is imported STATICALLY here (the meeting plane must reuse the group
// plane's membership policy). The reverse direction - groupsFactory needing the meeting
// service to revoke an SFU participant - is a LAZY import inside that closure, which keeps
// the module graph acyclic.
import { getDB } from "./db.js";
import { getIO } from "./socket.js";
import { createMeetingService } from "./meeting.js";
import { groupService } from "./groupsFactory.js";
import { mintParticipantToken, readLivekitConfig } from "./livekitToken.js";
import { deleteRoom, listParticipants, removeParticipant, updateParticipant } from "./livekitAdmin.js";

export const meetingService = () =>
  createMeetingService({
    getDB,
    getIO,
    // ONE membership implementation for both planes.
    requireParticipation: (groupId, actor) => groupService().requireParticipation(groupId, actor),
    requireGroupAdmin: (groupId, actor) => groupService().requireGroupAdmin(groupId, actor),
    recoverStale: (args) => groupService().recoverStale(args),
    // Token minting is local (HS256); no provider round-trip and no server SDK.
    issueToken: (args) => mintParticipantToken(args),
    removeParticipant,
    // Official mode: narrow/restore a participant's publish sources at the SFU.
    updateParticipantPermissions: updateParticipant,
    deleteRoom,
    listParticipants,
    readConfig: readLivekitConfig,
  });
