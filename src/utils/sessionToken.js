import jwt from "jsonwebtoken";

/* One place that signs and checks user login tokens.

   - Admin sessions last 12 hours; everyone else keeps 7 days.
   - Every token carries the user's tokenVersion ("tv"). Changing the
     password raises tokenVersion, so every older token stops working at
     once, on every device.
   - Short-lived tokens issued for another purpose (the admin login code
     step) carry "purpose" and are never accepted as a login. */

export const ADMIN_SESSION = "12h";
export const USER_SESSION = "7d";

export function signUserToken(user) {
  return jwt.sign(
    { id: user._id, role: user.role, tv: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: user.role === "admin" ? ADMIN_SESSION : USER_SESSION },
  );
}

/* Why a decoded token must be refused for this user, or null if it is
   fine. Tokens issued before tokenVersion existed have no "tv" and count
   as version 0, so nobody is logged out by this change itself. */
export function tokenRejection(decoded, user) {
  if (!decoded || decoded.purpose) return "Invalid token. Please login again.";
  if ((decoded.tv || 0) !== (user?.tokenVersion || 0)) {
    return "Your session ended because the password changed. Please login again.";
  }
  return null;
}
