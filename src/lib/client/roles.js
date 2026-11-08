// Client-side VIEW of the authoritative DB role. Server permissions ALWAYS come
// from the database (`users.role`); this only drives which controls are shown.
//
// The auth user object exposes the same role in two places — `user.role` (set by
// AuthProvider) and `user.dbUser.role` (the /api/users/me profile). We read BOTH
// so a transiently-missing profile cannot hide an existing admin.
export const SYSTEM_ADMIN_ROLE = "admin";

export const isSystemAdminUser = (user) =>
  Boolean(user) &&
  (user.role === SYSTEM_ADMIN_ROLE || user.dbUser?.role === SYSTEM_ADMIN_ROLE);
