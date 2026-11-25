// OFFICIAL MODE ("Live Show") <-> OPEN CALL ("Pre-Show Lobby").
//
// Lives in its own tiny module (not in groups.js) because BOTH planes need it and the meeting
// service must not pull the whole group service in just to read one boolean:
//
//   officialMode === true  - LIVE SHOW: every unmuted speaker is transcribed and translated
//                            (concurrent speaker-scoped turns; no floor hand-offs required).
//   officialMode === false - PRE-SHOW LOBBY: a plain audio/video call for everyone. No speech
//                            recognition turn is opened and no Azure translation is requested,
//                            so a casual lobby costs exactly nothing.
//
// The value is PERSISTED per group. A group written before the field existed inherits
// `GROUP_OFFICIAL_MODE_DEFAULT`; the default is ON because the product's whole purpose is live
// translation - a room must never silently stop translating after an upgrade. A deployment that
// wants a lobby-first experience sets GROUP_OFFICIAL_MODE_DEFAULT=false.
const OFFICIAL_TRUE_VALUES = new Set(["1", "true", "on", "yes"]);

export const defaultOfficialMode = (env = process.env) => {
  const raw = String(env?.GROUP_OFFICIAL_MODE_DEFAULT ?? "").trim().toLowerCase();
  // No override at all = LIVE SHOW (translation on).
  if (!raw) return true;
  return OFFICIAL_TRUE_VALUES.has(raw);
};

export const officialModeOf = (group, env = process.env) =>
  typeof group?.officialMode === "boolean" ? group.officialMode : defaultOfficialMode(env);
