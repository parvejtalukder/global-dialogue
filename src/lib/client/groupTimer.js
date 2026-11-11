// Pure helpers for the moderated room's turn timer. Framework-free so the countdown
// logic is unit-testable WITHOUT a DOM (this repo has none), alongside groupNav.js.
//
// The SERVER is authoritative: it stores an absolute `turnDeadlineAt` on the floor
// when recording starts and finalizes an over-time turn lazily. The client only
// RENDERS the remaining time — it never decides that a turn is over, because a local
// clock can disagree with the server's.
export const TURN_WARN_MS = 30000; // last 30 s: mark the countdown as urgent

// "m:ss" for a remaining duration (0 stays "0:00").
export const formatRemaining = (ms) => {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, "0")}`;
};

// Countdown state for the current speaker strip. Inactive whenever no recording
// turn has a deadline (room with the cap off, or granted-but-not-started).
export const turnCountdown = ({ floor, nowMs = Date.now(), warnMs = TURN_WARN_MS } = {}) => {
  const inactive = { active: false, remainingMs: null, warning: false, expired: false, label: "" };
  if (!floor || floor.state !== "recording" || !floor.turnDeadlineAt) return inactive;
  const deadline = new Date(floor.turnDeadlineAt).getTime();
  if (!Number.isFinite(deadline)) return inactive;
  const remainingMs = Math.max(0, deadline - Number(nowMs));
  return {
    active: true,
    remainingMs,
    warning: remainingMs <= Number(warnMs),
    expired: remainingMs <= 0,
    label: formatRemaining(remainingMs),
  };
};

// Values offered in the moderator's cap selector ("No limit" plus whole minutes),
// all inside the server's clamp (15 s … 30 min).
export const TURN_LIMIT_CHOICES_MS = [0, 120000, 300000, 600000, 900000, 1800000];

export const turnLimitLabel = (ms) => {
  const value = Number(ms) || 0;
  if (value <= 0) return "No limit";
  const minutes = Math.round(value / 60000);
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
};
