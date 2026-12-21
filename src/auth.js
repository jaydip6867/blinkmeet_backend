
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

import User from "./models/User.js";
import Activity from "./models/Activity.js";
import { inMaintenance } from "./utils/safety.js";

const JWT_SECRET =
  process.env.JWT_SECRET || "blinkmeet-dev-secret-change-in-prod";

/**
 * Records authentication activities in MongoDB.
 */
async function recordAuthActivity(req, details = {}) {
  try {
    const user = req.user || null;

    await Activity.create({
      id: crypto.randomUUID(),
      actorId: user?.id || null,
      actorName: user?.name || details.actorName || "Unknown visitor",
      actorEmail: user?.email || details.actorEmail || null,
      actorRole: user?.role || details.actorRole || "guest",

      action: details.action || "AUTH_EVENT",
      category: details.category || "security",
      description: details.description || "",

      targetUserId: details.targetUserId || null,
      targetUserName: details.targetUserName || null,

      metadata: details.metadata || {},

      ipAddress: req?.ip || null,
      userAgent: req?.get?.("user-agent") || null,

      status: details.status || "failed",
    });
  } catch (error) {
    console.error(
      "Authentication activity logging failed:",
      error.message
    );
  }
}

/**
 * Creates a JWT authentication token.
 */
export function signToken(user) {
  if (!user?.id) {
    throw new Error("Cannot create token: user ID is missing.");
  }

  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
    },
    JWT_SECRET,
    {
      expiresIn: "7d",
    }
  );
}

/**
 * Verifies a JWT token.
 */
export function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

/**
 * Checks whether the request has a valid authenticated user.
 */
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";

  const token = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : null;

  if (!token) {
    return res.status(401).json({
      error: "Authentication required.",
    });
  }

  let payload;

  try {
    payload = verifyToken(token);
  } catch (error) {
    await recordAuthActivity(req, {
      action: "INVALID_AUTH_TOKEN",
      category: "security",
      description:
        "A request was rejected because its authentication token was invalid or expired.",
      status: "failed",
    });

    return res.status(401).json({
      error: "Invalid or expired session token.",
    });
  }

  try {
    // Always retrieve the latest account information from MongoDB.
    const user = await User.findOne({
      id: payload.sub,
    }).lean();

    if (!user) {
      await recordAuthActivity(req, {
        action: "AUTH_ACCOUNT_NOT_FOUND",
        category: "security",
        description:
          "An authenticated request referenced an account that does not exist in MongoDB.",
        actorEmail: payload.email || null,
        actorRole: payload.role || "guest",
      });

      return res.status(401).json({
        error: "Account not found.",
      });
    }

    if (user.status !== "active") {
      const statusMessages = {
        deleted: "Your account has been deleted.",
        suspended: "Your account is currently suspended.",
        banned: "Your account is currently banned.",
      };

      const actionNames = {
        deleted: "DELETED_ACCOUNT_ACCESS_BLOCKED",
        suspended: "SUSPENDED_ACCOUNT_ACCESS_BLOCKED",
        banned: "BANNED_ACCOUNT_ACCESS_BLOCKED",
      };

      await recordAuthActivity(req, {
        action:
          actionNames[user.status] ||
          "INACTIVE_ACCOUNT_ACCESS_BLOCKED",
        category: "security",
        description:
          "An inactive account attempted to access a protected resource.",
        targetUserId: user.id,
        targetUserName: user.name,
        status: "blocked",
      });

      return res.status(403).json({
        error:
          statusMessages[user.status] ||
          "Your account is not active.",
      });
    }

    // Use the database role, not the role stored in the JWT.
    req.user = user;

    // Maintenance mode: users can still view pages, but cannot make changes.
    if (
      user.role !== "admin" &&
      req.method !== "GET" &&
      req.path !== "/auth/logout" &&
      (await inMaintenance())
    ) {
      return res.status(503).json({
        error: "BlinkMeet is under maintenance. Please try again later.",
      });
    }

    return next();
  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(500).json({
      error: "Authentication service unavailable.",
    });
  }
}

/**
 * Allows access only to administrator accounts.
 */
export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    void recordAuthActivity(req, {
      action: "ADMIN_ACCESS_DENIED",
      category: "security",
      description:
        "A non-administrator attempted to access an administrator resource.",
      status: "blocked",
    });

    return res.status(403).json({
      error: "Administrator access required.",
    });
  }

  return next();
}

/**
 * Allows access only to standard user accounts.
 */
export function requireUserOnly(req, res, next) {
  if (!req.user || req.user.role === "admin") {
    void recordAuthActivity(req, {
      action: "USER_PANEL_ACCESS_DENIED",
      category: "security",
      description:
        "An account without standard user permissions attempted to access a user-only resource.",
      status: "blocked",
    });

    return res.status(403).json({
      error:
        "User panel access is restricted to standard user accounts.",
    });
  }

  return next();
}
