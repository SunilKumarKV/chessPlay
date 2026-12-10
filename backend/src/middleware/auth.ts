// @ts-nocheck
import jwt from "jsonwebtoken";
import { getJwtSecret, getRequestAccessToken, requiresEmailVerification } from "../utils/security";
import User from "../models/User";

const auth = async (req, res, next) => {
  try {
    const token = getRequestAccessToken(req);

    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, getJwtSecret('access'));
    if (decoded.type && decoded.type !== 'access') {
      return res.status(401).json({ message: 'Invalid token type' });
    }
    if (!decoded.userId) {
      return res.status(401).json({ message: 'Invalid token payload' });
    }

    const user = await User.findById(String(decoded.userId)).select("-password");
    if (!user || user.deletedAt || user.isBanned) {
      return res.status(401).json({ message: 'Invalid or restricted session' });
    }
    if (typeof decoded.tokenVersion === 'number' && decoded.tokenVersion !== (user.tokenVersion || 0)) {
      return res.status(401).json({ message: 'Session has expired' });
    }
    if (requiresEmailVerification(user) && !(req.baseUrl === "/api/auth" && ["/resend-verification", "/verify-email"].includes(req.route?.path))) {
      return res.status(403).json({ message: 'Email verification required', code: 'EMAIL_VERIFICATION_REQUIRED' });
    }

    req.user = {
      ...decoded,
      userId: user.id,
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role || (user.isAdmin ? "ADMIN" : "USER"),
      emailVerified: Boolean(user.emailVerified),
      isAdmin: Boolean(user.isAdmin),
    };
    return next();
  } catch (error) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
};

export default auth;
