
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import multer from "multer";

// Keep these helpers to preserve compatibility with existing password hashes.
// No JSON database operations are used in this file.
import { hashPassword, verifyPassword } from "./store.js";

import {
  requireAdmin,
  requireAuth,
  requireUserOnly,
  signToken,
} from "./auth.js";

import { runtimeState, disconnectUser } from "./socket.js";
import {
  sendVerificationEmail,
  sendPasswordResetEmail,
} from "./utils/mailer.js";
import { verifyFirebaseIdToken } from "./config/firebaseAdmin.js";
import User from "./models/User.js";
import Setting from "./models/Setting.js";
import Activity from "./models/Activity.js";
import Notification from "./models/Notification.js";
import DirectMessage from "./models/DirectMessage.js";
import ProfileView from "./models/ProfileView.js";
import FriendRequest from "./models/FriendRequest.js";
import Friendship from "./models/Friendship.js";
import Report from "./models/Report.js";
import Contact from "./models/Contact.js";
import ResetToken from "./models/ResetToken.js";
import EmailVerification from "./models/EmailVerification.js";

import { cleanText as filterText } from "./utils/safety.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const makeId = (prefix, length = 8) =>
  `${prefix}-${crypto.randomUUID().replace(/-/g, "").slice(0, length)}`;

const now = () => new Date();

const sanitizeUser = (user) => {
  if (!user) return null;

  const {
    passwordHash,
    googleId,
    firebaseUid,
    __v,
    _id,
    ...safeUser
  } = typeof user.toObject === "function" ? user.toObject() : user;

  return safeUser;
};

const getFriendCode = () => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "BM-";

  for (let i = 0; i < 6; i += 1) {
    code += chars[crypto.randomInt(chars.length)];
  }

  return code;
};

const generateUniqueFriendCode = async () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = getFriendCode();
    const exists = await User.exists({ friendCode: code });

    if (!exists) return code;
  }

  throw new Error("Unable to generate a unique Friend ID.");
};

const isActiveUser = (user) => Boolean(user && user.status === "active");
const isDemoAccount = (user) => Boolean(user?.isDemo);

const demoAccountError = (action) => ({
  error: `Demo accounts cannot ${action}.`,
});

const hasBlockedEither = (user, otherUser) =>
  (user?.blockedUsers || []).includes(otherUser.id) ||
  (otherUser?.blockedUsers || []).includes(user.id);

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isShownOnline = (user) =>
  user.preferences?.showOnlineStatus !== false &&
  runtimeState.onlineUsers.has(user.id);

const getFriendProfile = (user) => ({
  id: user.id,
  name: user.name,
  country: user.country || "",
  city: user.city || "",
  bio: user.bio || "",
  avatar: user.avatar || null,
  avatarUrl: user.avatarUrl || null,
  avatarColor: user.avatarColor,
  online: isShownOnline(user),
});

const areFriends = async (userId, friendId) =>
  Boolean(
    await Friendship.exists({
      $or: [
        { userIds: { $all: [userId, friendId] } },
        { user1Id: userId, user2Id: friendId },
        { user1Id: friendId, user2Id: userId },
      ],
    })
  );

const getPlatformSettings = async () => {
  return Setting.findOneAndUpdate(
    { key: "platform" },
    {
      $setOnInsert: {
        key: "platform",
        maxMessagesPerMinute: 25,
        allowNewRegistrations: true,
        maintenanceMode: false,
        profanityFilterEnabled: true,
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  ).lean();
};

const recordActivity = async (req, details = {}) => {
  try {
    const user = req.user || null;

    await Activity.create({
      id: makeId("activity", 12),
      actorId: user?.id || details.actorId || null,
      actorName: user?.name || details.actorName || "Unknown visitor",
      actorEmail: user?.email || details.actorEmail || null,
      actorRole: user?.role || details.actorRole || "guest",
      action: details.action || "UNKNOWN_ACTION",
      category: details.category || "system",
      description: details.description || "",
      targetUserId: details.targetUserId || null,
      targetUserName: details.targetUserName || null,
      metadata: details.metadata || {},
      ipAddress: req?.ip || null,
      userAgent: req?.get?.("user-agent") || null,
      status: details.status || "success",
      createdAt: now(),
    });
  } catch (error) {
    console.error("Activity logging failed:", error.message);
  }
};

const createNotification = async ({
  userId,
  type,
  title,
  body,
  link,
  createdAt = now(),
}) => {
  return Notification.create({
    id: makeId("notif"),
    userId,
    type,
    title,
    body,
    link,
    read: false,
    createdAt,
  });
};

export function createRouter() {
  const router = express.Router();

  // ==================== Profile Image Upload ====================

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const PROFILE_UPLOAD_DIR = path.join(
    __dirname,
    "..",
    "uploads",
    "profiles"
  );

  fs.mkdirSync(PROFILE_UPLOAD_DIR, { recursive: true });

  const profileUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) =>
        cb(null, PROFILE_UPLOAD_DIR),
      filename: (_req, file, cb) => {
        const extensions = {
          "image/jpeg": ".jpg",
          "image/png": ".png",
          "image/webp": ".webp",
        };

        cb(
          null,
          `${crypto.randomUUID()}${extensions[file.mimetype] || ""}`
        );
      },
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowedTypes = [
        "image/jpeg",
        "image/png",
        "image/webp",
      ];

      if (!allowedTypes.includes(file.mimetype)) {
        return cb(
          new Error("Only JPG, PNG and WEBP images are allowed.")
        );
      }

      cb(null, true);
    },
  });

  // ==================== Health ====================

  router.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      onlineUsers: runtimeState.onlineUsers.size,
      activeRooms: runtimeState.activeRooms.size,
    });
  });

  // ==================== Authentication ====================

  router.get("/auth/config", (_req, res) => {
    const googleClientId = process.env.GOOGLE_CLIENT_ID || null;
    res.json({
      googleClientId,
      googleDevFallback:
        !googleClientId && process.env.NODE_ENV !== "production",
    });
  });

  router.post(
    "/auth/register/send-code",
    asyncHandler(async (req, res) => {
      const settings = await getPlatformSettings();

      if (!settings.allowNewRegistrations) {
        return res.status(403).json({
          error: "New registrations are temporarily paused.",
        });
      }

      const { name, email, password, country, city } = req.body || {};

      const cleanName = String(name || "").trim();
      const cleanEmail = String(email || "").trim().toLowerCase();
      const cleanCountry = String(country || "").trim();
      const cleanCity = String(city || "").trim();

      if (cleanName.length < 2) {
        return res.status(400).json({
          error: "Display name must be at least 2 characters.",
        });
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({
          error: "Please provide a valid email address.",
        });
      }

      if (String(password || "").length < 6) {
        return res.status(400).json({
          error: "Password must be at least 6 characters.",
        });
      }

      if (!cleanCountry) {
        return res.status(400).json({
          error: "Please enter your country.",
        });
      }

      if (!cleanCity) {
        return res.status(400).json({
          error: "Please enter your city.",
        });
      }

      if (await User.exists({ email: cleanEmail })) {
        return res.status(409).json({
          error: "An account with that email already exists.",
        });
      }

      const previous = await EmailVerification.findOne({ email: cleanEmail }).lean();
      if (previous && Date.now() - new Date(previous.createdAt).getTime() < 60_000) {
        return res.status(429).json({
          error: "Please wait 60 seconds before asking for a new code.",
        });
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      const expiresAt = new Date(Date.now() + 15 * 60_000);

      await EmailVerification.findOneAndUpdate(
        { email: cleanEmail },
        {
          $set: {
            code,
            attempts: 0,
            expiresAt,
            createdAt: now(),
          },
        },
        { upsert: true, returnDocument: "after" }
      );

      const mailResult = await sendVerificationEmail({
        to: cleanEmail,
        name: cleanName,
        code,
      });

      await recordActivity(req, {
        actorName: cleanName,
        actorEmail: cleanEmail,
        actorRole: "guest",
        action: "REGISTRATION_CODE_SENT",
        category: "authentication",
        description: mailResult.delivered
          ? `Verification code sent to ${cleanEmail}.`
          : `Verification email to ${cleanEmail} failed.`,
        status: mailResult.delivered ? "success" : "failed",
      });

      if (!mailResult.delivered) {
        return res.status(502).json({
          error: "We could not send the email. Please try again later.",
        });
      }

      return res.json({
        message: `Verification code sent to ${cleanEmail}.`,
        email: cleanEmail,
        emailSent: true,
      });
    })
  );

  router.post(
    "/auth/register",
    asyncHandler(async (req, res) => {
      const settings = await getPlatformSettings();

      if (!settings.allowNewRegistrations) {
        return res.status(403).json({
          error: "New registrations are temporarily paused.",
        });
      }

      const { name, email, password, country, city, verificationCode } =
        req.body || {};

      const cleanName = String(name || "").trim();
      const cleanEmail = String(email || "").trim().toLowerCase();
      const cleanCountry = String(country || "").trim();
      const cleanCity = String(city || "").trim();
      const cleanCode = String(verificationCode || "").trim();

      if (cleanName.length < 2) {
        return res.status(400).json({
          error: "Display name must be at least 2 characters.",
        });
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({
          error: "Please provide a valid email address.",
        });
      }

      if (String(password || "").length < 6) {
        return res.status(400).json({
          error: "Password must be at least 6 characters.",
        });
      }

      if (!cleanCountry) {
        return res.status(400).json({
          error: "Please enter your country.",
        });
      }

      if (!cleanCity) {
        return res.status(400).json({
          error: "Please enter your city.",
        });
      }

      if (!/^\d{6}$/.test(cleanCode)) {
        return res.status(400).json({
          error: "Please enter the 6-digit verification code sent to your email.",
        });
      }

      if (await User.exists({ email: cleanEmail })) {
        return res.status(409).json({
          error: "An account with that email already exists.",
        });
      }

      const verificationRecord = await EmailVerification.findOne({
        email: cleanEmail,
      }).lean();

      if (!verificationRecord) {
        return res.status(400).json({
          error: "Please request a verification code first.",
        });
      }

      if (new Date(verificationRecord.expiresAt).getTime() < Date.now()) {
        await EmailVerification.deleteOne({ email: cleanEmail });
        return res.status(400).json({
          error: "Verification code expired. Please request a new code.",
        });
      }

      if ((verificationRecord.attempts || 0) >= 5) {
        await EmailVerification.deleteOne({ email: cleanEmail });
        return res.status(429).json({
          error: "Too many failed attempts. Please request a new code.",
        });
      }

      if (verificationRecord.code !== cleanCode) {
        await EmailVerification.updateOne(
          { email: cleanEmail },
          { $inc: { attempts: 1 } }
        );
        return res.status(400).json({
          error: "Invalid verification code. Please check your email and try again.",
        });
      }

      await EmailVerification.deleteOne({ email: cleanEmail });

      const palette = [
        "#3b2d7d",
        "#4f46e5",
        "#0d9488",
        "#2563eb",
        "#7c3aed",
      ];

      const newUser = await User.create({
        id: `usr-${crypto.randomUUID().slice(0, 8)}`,
        friendCode: await generateUniqueFriendCode(),
        name: cleanName,
        email: cleanEmail,
        passwordHash: hashPassword(password),
        authProvider: "local",
        emailVerified: true,
        role: "user",
        status: "active",
        isDemo: false,
        country: cleanCountry.slice(0, 80),
        city: cleanCity.slice(0, 80),
        avatarColor: palette[
          Math.floor(Math.random() * palette.length)
        ],
        bio: "",
        preferences: {
          topic: "Any",
          showOnlineStatus: true,
          allowTypingIndicator: true,
        },
        blockedUsers: [],
        createdAt: now(),
      });

      await createNotification({
        userId: newUser.id,
        type: "system",
        title: "Welcome to BlinkMeet",
        body:
          "Your email is verified and your account is ready. Jump into Random Chat or update your profile!",
        link: "/random-chat",
      });

      await recordActivity(req, {
        actorId: newUser.id,
        actorName: newUser.name,
        actorEmail: newUser.email,
        actorRole: newUser.role,
        action: "USER_REGISTERED",
        category: "authentication",
        description: `${newUser.name} verified their email and created a BlinkMeet account.`,
        targetUserId: newUser.id,
        targetUserName: newUser.name,
        metadata: {
          registrationMethod: "email_verified",
          friendCode: newUser.friendCode,
        },
      });

      return res.status(201).json({
        token: signToken(newUser),
        user: sanitizeUser(newUser),
      });
    })
  );

  // Firebase Email/Password registration after email verification.
  // The client sends a Firebase ID token only after the user clicks
  // the verification link and refreshes their Firebase user record.
  router.post(
    "/auth/firebase-email",
    asyncHandler(async (req, res) => {
      const { credential, name, country, city } = req.body || {};

      if (!credential || typeof credential !== "string") {
        return res.status(400).json({
          error: "Firebase authentication credential is required.",
        });
      }

      let decodedToken;

      try {
        decodedToken = await verifyFirebaseIdToken(credential);
      } catch (error) {
        console.error("Firebase email token verification failed:", {
          code: error?.code || "UNKNOWN",
          message: error?.message || "Unknown Firebase Admin verification error.",
        });

        return res.status(401).json({
          error: "Firebase authentication could not be verified. Please sign in again.",
        });
      }

      if (decodedToken.firebase?.sign_in_provider !== "password") {
        return res.status(401).json({
          error: "Please use email and password to register with this endpoint.",
        });
      }

      if (decodedToken.email_verified !== true) {
        return res.status(403).json({
          error: "Please verify your email address before creating your BlinkMeet account.",
        });
      }

      const cleanEmail = String(decodedToken.email || "")
        .trim()
        .toLowerCase();
      const cleanName = String(name || decodedToken.name || "")
        .trim()
        .slice(0, 50);
      const cleanCountry = String(country || "").trim().slice(0, 80);
      const cleanCity = String(city || "").trim().slice(0, 80);

      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({
          error: "A valid verified email address is required.",
        });
      }

      if (cleanName.length < 2) {
        return res.status(400).json({
          error: "Display name must be at least 2 characters.",
        });
      }

      if (!cleanCountry || !cleanCity) {
        return res.status(400).json({
          error: "Please provide your country and city.",
        });
      }

      const settings = await getPlatformSettings();

      if (!settings.allowNewRegistrations) {
        return res.status(403).json({
          error: "New registrations are temporarily paused.",
        });
      }

      const existingUser = await User.findOne({ email: cleanEmail }).lean();

      if (existingUser) {
        return res.status(409).json({
          error: "An account with that email already exists. Please log in instead.",
        });
      }

      const palette = [
        "#3b2d7d",
        "#4f46e5",
        "#0d9488",
        "#2563eb",
        "#7c3aed",
      ];

      const newUser = await User.create({
        id: `usr-${crypto.randomUUID().slice(0, 8)}`,
        friendCode: await generateUniqueFriendCode(),
        name: cleanName,
        email: cleanEmail,
        authProvider: "firebase",
        firebaseUid: decodedToken.uid,
        // Firebase manages the password for this account.
        passwordHash: null,
        emailVerified: true,
        role: "user",
        status: "active",
        isDemo: false,
        country: cleanCountry,
        city: cleanCity,
        avatarColor: palette[Math.floor(Math.random() * palette.length)],
        bio: "",
        preferences: {
          topic: "Any",
          showOnlineStatus: true,
          allowTypingIndicator: true,
        },
        blockedUsers: [],
        createdAt: now(),
      });

      await createNotification({
        userId: newUser.id,
        type: "system",
        title: "Welcome to BlinkMeet",
        body: "Your email is verified and your account is ready. Update your profile or start chatting!",
        link: "/random-chat",
      });

      await recordActivity(req, {
        actorId: newUser.id,
        actorName: newUser.name,
        actorEmail: newUser.email,
        actorRole: newUser.role,
        action: "USER_REGISTERED",
        category: "authentication",
        description: `${newUser.name} registered after verifying their email with Firebase.`,
        targetUserId: newUser.id,
        targetUserName: newUser.name,
        metadata: {
          registrationMethod: "firebase_email",
          firebaseUid: decodedToken.uid,
          friendCode: newUser.friendCode,
        },
      });

      return res.status(201).json({
        token: signToken(newUser),
        user: sanitizeUser(newUser),
      });
    })
  );

  // Firebase Email/Password login. Firebase validates the password on the client;
  // this endpoint verifies the ID token and issues the normal BlinkMeet session.
  router.post(
    "/auth/firebase-email/login",
    asyncHandler(async (req, res) => {
      const { credential } = req.body || {};

      if (!credential || typeof credential !== "string") {
        return res.status(400).json({
          error: "Firebase authentication credential is required.",
        });
      }

      let decodedToken;

      try {
        decodedToken = await verifyFirebaseIdToken(credential);
      } catch (error) {
        console.error("Firebase email login token verification failed:", {
          code: error?.code || "UNKNOWN",
          message: error?.message || "Unknown Firebase Admin verification error.",
        });

        return res.status(401).json({
          error: "Firebase authentication could not be verified. Please sign in again.",
        });
      }

      if (decodedToken.firebase?.sign_in_provider !== "password") {
        return res.status(401).json({
          error: "Please sign in using your email and password.",
        });
      }

      if (decodedToken.email_verified !== true) {
        return res.status(403).json({
          error: "Please verify your email address before logging in.",
        });
      }

      const email = String(decodedToken.email || "").trim().toLowerCase();
      if (!email || !decodedToken.uid) {
        return res.status(401).json({
          error: "The Firebase account is missing required information.",
        });
      }

      let user = await User.findOne({ firebaseUid: decodedToken.uid }).lean();

      // Migrate accounts created by the earlier Firebase registration route,
      // which stored authProvider="local" and did not save the Firebase UID.
      if (!user) {
        const legacyFirebaseUser = await User.findOne({ email }).lean();

        if (
          legacyFirebaseUser &&
          legacyFirebaseUser.authProvider === "local" &&
          legacyFirebaseUser.emailVerified === true
        ) {
          const hasPasswordHash = await User.findOne({ id: legacyFirebaseUser.id })
            .select("+passwordHash")
            .lean();

          if (!hasPasswordHash?.passwordHash) {
            user = await User.findOneAndUpdate(
              { id: legacyFirebaseUser.id, authProvider: "local" },
              { $set: { authProvider: "firebase", firebaseUid: decodedToken.uid } },
              { returnDocument: "after" }
            ).lean();
          }
        }
      }

      if (!user || user.email !== email) {
        return res.status(401).json({
          error: "No BlinkMeet account is linked to this Firebase email. Please register first.",
        });
      }

      if (user.role === "admin") {
        return res.status(403).json({
          error: "Administrator accounts must sign in with email and password.",
        });
      }

      if (user.status !== "active") {
        await recordActivity(req, {
          actorId: user.id,
          actorName: user.name,
          actorEmail: user.email,
          actorRole: user.role,
          action: "LOGIN_BLOCKED",
          category: "authentication",
          description: `Firebase email login blocked because account is ${user.status}.`,
          status: "blocked",
        });

        return res.status(403).json({
          error: `Account is ${user.status}. Contact support.`,
        });
      }

      await recordActivity(req, {
        actorId: user.id,
        actorName: user.name,
        actorEmail: user.email,
        actorRole: user.role,
        action: "USER_LOGIN",
        category: "authentication",
        description: `${user.name} logged in with Firebase email/password.`,
        metadata: { provider: "firebase_email" },
      });

      return res.json({
        token: signToken(user),
        user: sanitizeUser(user),
      });
    })
  );

  router.post(
    "/auth/google",
    asyncHandler(async (req, res) => {
      const { credential } = req.body || {};

      if (!credential || typeof credential !== "string") {
        return res.status(400).json({
          error: "Google sign-in credential is required.",
        });
      }

      let decodedToken;

      // 1. Verify Firebase ID token using Firebase Admin SDK.
      try {
        decodedToken = await verifyFirebaseIdToken(credential);
      } catch (error) {
        // Never log or return the Firebase ID token or private credentials.
        const firebaseError = {
          code: error?.code || "UNKNOWN",
          message: error?.message || "Unknown Firebase Admin verification error.",
          projectId:
            process.env.FIREBASE_PROJECT_ID ||
            process.env.GCLOUD_PROJECT ||
            "Not configured",
        };

        console.error("Firebase token verification failed:", firebaseError);

        return res.status(401).json({
          error: "Firebase token verification failed.",
          // Extra diagnostic information is returned only during local development.
          ...(process.env.NODE_ENV !== "production"
            ? {
                diagnostic: {
                  code: firebaseError.code,
                  message: firebaseError.message,
                  projectId: firebaseError.projectId,
                  hint:
                    "Check that FIREBASE_SERVICE_ACCOUNT_BASE64 belongs to the same Firebase project as the frontend.",
                },
              }
            : {}),
        });
      }

      // 2. Ensure the user authenticated through Google.
      if (decodedToken.firebase?.sign_in_provider !== "google.com") {
        console.error("Google login rejected: unexpected Firebase provider.", {
          provider: decodedToken.firebase?.sign_in_provider || "missing",
          audience: decodedToken.aud || "missing",
        });

        return res.status(401).json({
          error: "Please sign in using your Google account.",
          ...(process.env.NODE_ENV !== "production"
            ? {
                diagnostic: {
                  reason: "Unexpected Firebase sign-in provider.",
                  provider: decodedToken.firebase?.sign_in_provider || null,
                },
              }
            : {}),
        });
      }

      // 3. Get the original Google provider ID.
      const googleId =
        decodedToken.firebase?.identities?.["google.com"]?.[0] ||
        decodedToken.sub;
      const email = String(decodedToken.email || "")
        .trim()
        .toLowerCase();

      const name = String(
        decodedToken.name || email.split("@")[0] || ""
      )
        .trim()
        .slice(0, 50);

      const picture = String(decodedToken.picture || "");

      if (!googleId || !email || !name) {
        console.error("Google login rejected: required account claims are missing.", {
          hasGoogleId: Boolean(googleId),
          hasEmail: Boolean(email),
          hasName: Boolean(name),
          audience: decodedToken.aud || "missing",
        });

        return res.status(401).json({
          error: "Unable to retrieve your Google account information.",
        });
      }

      // 4. Only accept verified email addresses.
      if (decodedToken.email_verified !== true) {
        console.error("Google login rejected: email is not verified.", {
          emailVerified: decodedToken.email_verified ?? null,
        });

        return res.status(401).json({
          error: "Your Google account email is not verified.",
        });
      }

      // 5. Find an existing account by Google ID or email.
      let user = await User.findOne({
        $or: [
          { googleId },
          { email },
        ],
      })
        .select("+googleId")
        .lean();

      if (user) {
        // Do not allow administrator accounts to use Google login.
        if (user.role === "admin") {
          return res.status(403).json({
            error:
              "Administrator accounts must sign in with email and password.",
          });
        }

        // Do not allow suspended, banned, or deleted accounts.
        if (user.status !== "active") {
          await recordActivity(req, {
            actorId: user.id,
            actorName: user.name,
            actorEmail: user.email,
            actorRole: user.role,
            action: "LOGIN_BLOCKED",
            category: "authentication",
            description:
              `Google login blocked because account is ${user.status}.`,
            status: "blocked",
          });

          return res.status(403).json({
            error: `Account is ${user.status}. Contact support.`,
          });
        }

        // Prevent linking a different Google account to an existing account.
        if (user.googleId && user.googleId !== googleId) {
          return res.status(409).json({
            error:
              "This email is already associated with a different Google account.",
          });
        }

        // Update only missing Google-related information.
        // Existing account details and passwords remain unchanged.
        const updates = {
          emailVerified: true,
        };

        if (!user.googleId) {
          updates.googleId = googleId;
        }

        if (!user.avatarUrl && picture) {
          updates.avatarUrl = picture;
        }

        user = await User.findOneAndUpdate(
          { id: user.id },
          { $set: updates },
          { returnDocument: "after" }
        ).lean();

        await recordActivity(req, {
          actorId: user.id,
          actorName: user.name,
          actorEmail: user.email,
          actorRole: user.role,
          action: "USER_LOGIN",
          category: "authentication",
          description: `${user.name} signed in with Google.`,
          metadata: {
            provider: "firebase_google",
          },
        });

        return res.json({
          token: signToken(user),
          user: sanitizeUser(user),
        });
      }

      // 6. Check whether new registrations are enabled.
      const settings = await getPlatformSettings();

      if (!settings.allowNewRegistrations) {
        return res.status(403).json({
          error: "New registrations are temporarily paused.",
        });
      }

      // 7. Create a new BlinkMeet account.
      const palette = [
        "#3b2d7d",
        "#4f46e5",
        "#0d9488",
        "#2563eb",
        "#7c3aed",
      ];

      const newUser = await User.create({
        id: `usr-${crypto.randomUUID().slice(0, 8)}`,
        friendCode: await generateUniqueFriendCode(),

        name,
        email,
        googleId,

        authProvider: "google",
        passwordHash: null,
        emailVerified: true,

        role: "user",
        status: "active",
        isDemo: false,

        country: "",
        city: "",

        avatarColor:
          palette[Math.floor(Math.random() * palette.length)],

        avatarUrl: picture,
        bio: "",

        preferences: {
          topic: "Any",
          showOnlineStatus: true,
          allowTypingIndicator: true,
        },

        blockedUsers: [],
        createdAt: now(),
      });

      // 8. Create welcome notification.
      await createNotification({
        userId: newUser.id,
        type: "system",
        title: "Welcome to BlinkMeet",
        body:
          "You signed in with Google! Update your location in Profile or start chatting right away.",
        link: "/random-chat",
      });

      // 9. Record registration activity.
      await recordActivity(req, {
        actorId: newUser.id,
        actorName: newUser.name,
        actorEmail: newUser.email,
        actorRole: newUser.role,
        action: "USER_REGISTERED",
        category: "authentication",
        description: `${newUser.name} registered with Google.`,
        targetUserId: newUser.id,
        targetUserName: newUser.name,
        metadata: {
          registrationMethod: "firebase_google",
          friendCode: newUser.friendCode,
        },
      });

      // 10. Return the normal BlinkMeet JWT session.
      return res.status(201).json({
        token: signToken(newUser),
        user: sanitizeUser(newUser),
      });
    })
  );
  // ==================== Login ====================

  router.post(
    "/auth/login",
    asyncHandler(async (req, res) => {
      const { email, password, adminOnly } = req.body || {};
      const cleanEmail = String(email || "").trim().toLowerCase();

      const user = await User.findOne({ email: cleanEmail })
        .select("+passwordHash")
        .lean();

      if (
        !user ||
        !user.passwordHash ||
        !verifyPassword(String(password || ""), user.passwordHash)
      ) {
        await recordActivity(req, {
          action: "LOGIN_FAILED",
          category: "authentication",
          description: "A login attempt failed.",
          actorName: "Unknown visitor",
          actorEmail: cleanEmail || null,
          actorRole: "guest",
          status: "failed",
        });

        return res.status(401).json({
          error: "Invalid email or password.",
        });
      }

      if (adminOnly && user.role !== "admin") {
        await recordActivity(req, {
          actorId: user.id,
          actorName: user.name,
          actorEmail: user.email,
          actorRole: user.role,
          action: "ADMIN_LOGIN_DENIED",
          category: "authentication",
          description:
            "A non-admin account attempted to access the admin portal.",
          status: "failed",
        });

        return res.status(403).json({
          error: "This portal is restricted to administrators.",
        });
      }

      if (user.status !== "active") {
        await recordActivity(req, {
          actorId: user.id,
          actorName: user.name,
          actorEmail: user.email,
          actorRole: user.role,
          action: "LOGIN_BLOCKED",
          category: "authentication",
          description:
            `Login was blocked because the account is ${user.status}.`,
          status: "blocked",
          metadata: { accountStatus: user.status },
        });

        return res.status(403).json({
          error: `Account is ${user.status}. Contact support.`,
        });
      }

      await recordActivity(req, {
        actorId: user.id,
        actorName: user.name,
        actorEmail: user.email,
        actorRole: user.role,
        action: "USER_LOGIN",
        category: "authentication",
        description: `${user.name} logged in.`,
      });

      return res.json({
        token: signToken(user),
        user: sanitizeUser(user),
      });
    })
  );

  // ==================== Forgot Password ====================

  router.post(
    "/auth/forgot-password",
    asyncHandler(async (req, res) => {
      const cleanEmail = String(
        req.body?.email || ""
      ).trim().toLowerCase();

      const user = await User.findOne({ email: cleanEmail }).lean();

      const genericResponse = {
        message:
          "If an eligible account exists for that email, a reset code has been sent.",
      };

      if (
        !user ||
        !isActiveUser(user) ||
        isDemoAccount(user)
      ) {
        return res.json(genericResponse);
      }

      const previous = await ResetToken.findOne({ email: cleanEmail }).lean();
      if (previous && Date.now() - new Date(previous.createdAt).getTime() < 60_000) {
        return res.json(genericResponse);
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      const expiresAt = new Date(Date.now() + 15 * 60_000);

      await ResetToken.findOneAndUpdate(
        { email: cleanEmail },
        {
          $set: { code, expiresAt, attempts: 0, createdAt: now() },
        },
        { upsert: true, returnDocument: "after" }
      );

      const mailResult = await sendPasswordResetEmail({
        to: cleanEmail,
        name: user.name,
        code,
      });

      await recordActivity(req, {
        actorId: user.id,
        actorName: user.name,
        actorEmail: user.email,
        actorRole: user.role,
        action: "PASSWORD_RESET_REQUESTED",
        category: "authentication",
        description: "A password reset code was requested.",
      });

      if (!mailResult.delivered) {
        console.error("Password reset email could not be sent.");
      }

      // Same reply whether or not the account exists.
      return res.json(genericResponse);
    })
  );

  // ==================== Reset Password ====================

  router.post(
    "/auth/reset-password",
    asyncHandler(async (req, res) => {
      const { email, code, newPassword } = req.body || {};
      const cleanEmail = String(email || "").trim().toLowerCase();

      const user = await User.findOne({ email: cleanEmail }).lean();

      if (!user || !isActiveUser(user)) {
        return res.status(400).json({
          error: "This account cannot reset its password.",
        });
      }

      if (isDemoAccount(user)) {
        return res.status(403).json(
          demoAccountError("reset their password")
        );
      }

      const record = await ResetToken.findOne({
        email: cleanEmail,
      }).lean();

      // Lock the code after 5 wrong tries.
      if (record && (record.attempts || 0) >= 5) {
        return res.status(429).json({
          error: "Too many failed attempts. Please request a new code.",
        });
      }
      if (record && record.code !== String(code || "")) {
        await ResetToken.updateOne({ email: cleanEmail }, { $inc: { attempts: 1 } });
      }

      if (
        !record ||
        record.code !== String(code || "") ||
        new Date(record.expiresAt).getTime() < Date.now()
      ) {
        return res.status(400).json({
          error: "Invalid or expired reset code.",
        });
      }

      if (String(newPassword || "").length < 6) {
        return res.status(400).json({
          error: "New password must be at least 6 characters.",
        });
      }

      await User.updateOne(
        { id: user.id },
        { $set: { passwordHash: hashPassword(newPassword) } }
      );

      await ResetToken.deleteOne({ email: cleanEmail });

      await recordActivity(req, {
        actorId: user.id,
        actorName: user.name,
        actorEmail: user.email,
        actorRole: user.role,
        action: "PASSWORD_RESET_COMPLETED",
        category: "authentication",
        description: "The account password was reset successfully.",
      });

      return res.json({
        message: "Password updated successfully. You can now log in.",
      });
    })
  );

  // ==================== Current User ====================

  router.get("/auth/me", requireAuth, (req, res) => {
    res.json({ user: sanitizeUser(req.user) });
  });

  router.post(
    "/auth/logout",
    requireAuth,
    asyncHandler(async (req, res) => {
      await recordActivity(req, {
        action: req.user.role === "admin" ? "ADMIN_LOGOUT" : "USER_LOGOUT",
        category: "authentication",
        description: `${req.user.name} logged out.`,
      });
      return res.json({ ok: true });
    })
  );

  // ==================== User Profile & Settings ====================

  router.patch(
    "/users/profile",
    requireAuth,
    requireUserOnly,
    profileUpload.single("profileImage"),
    asyncHandler(async (req, res) => {
      try {
        const {
          name,
          bio,
          country,
          city,
          avatar,
          avatarColor,
        } = req.body || {};

        const updates = {};
        const previousName = req.user.name;

        if (typeof name === "string" && name.trim().length >= 2) {
          updates.name = name.trim().slice(0, 50);
        }

        if (typeof bio === "string") {
          updates.bio = bio.trim().slice(0, 240);
        }

        if (typeof country === "string") {
          updates.country = country.trim().slice(0, 80);
        }

        if (typeof city === "string") {
          updates.city = city.trim().slice(0, 80);
        }

        if (
          typeof avatarColor === "string" &&
          /^#[0-9a-fA-F]{6}$/.test(avatarColor)
        ) {
          updates.avatarColor = avatarColor;
        }

        if (req.body.preferences) {
          let preferences = req.body.preferences;

          if (typeof preferences === "string") {
            preferences = JSON.parse(preferences);
          }

          if (
            preferences &&
            typeof preferences === "object" &&
            !Array.isArray(preferences)
          ) {
            const allowedPreferences = {};

            if (typeof preferences.topic === "string") {
              allowedPreferences.topic = preferences.topic;
            }

            if (typeof preferences.showOnlineStatus === "boolean") {
              allowedPreferences.showOnlineStatus =
                preferences.showOnlineStatus;
            }

            if (typeof preferences.allowTypingIndicator === "boolean") {
              allowedPreferences.allowTypingIndicator =
                preferences.allowTypingIndicator;
            }

            for (const [key, value] of Object.entries(allowedPreferences)) {
              updates[`preferences.${key}`] = value;
            }
          }
        }

        if (req.file) {
          updates.avatarUrl =
            `/uploads/profiles/${req.file.filename}`;
          updates.avatar = null;
        } else if (typeof avatar === "string" && avatar.trim()) {
          updates.avatar = avatar.trim();
          updates.avatarUrl = null;
        }

        const updatedUser = await User.findOneAndUpdate(
          { id: req.user.id },
          { $set: updates },
          { returnDocument: "after", runValidators: true }
        ).lean();

        await recordActivity(req, {
          action: "PROFILE_UPDATED",
          category: "profile",
          description:
            `${updatedUser.name} updated their profile.`,
          metadata: {
            nameChanged: previousName !== updatedUser.name,
          },
        });

        return res.json({ user: sanitizeUser(updatedUser) });
      } catch (error) {
        console.error("Profile update error:", error);

        return res.status(500).json({
          error: "Unable to update profile. Please try again.",
        });
      }
    })
  );

  // ==================== Change Password ====================

  router.patch(
    "/users/password",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      if (isDemoAccount(req.user)) {
        return res.status(403).json(
          demoAccountError("change their password")
        );
      }

      const { currentPassword, newPassword } = req.body || {};

      const userWithPassword = await User.findOne({ id: req.user.id })
        .select("+passwordHash")
        .lean();

      if (!userWithPassword?.passwordHash) {
        return res.status(400).json({
          error:
            "Google accounts sign in via Google and do not have a local password.",
        });
      }

      if (
        !verifyPassword(
          String(currentPassword || ""),
          userWithPassword.passwordHash
        )
      ) {
        return res.status(400).json({
          error: "Current password is incorrect.",
        });
      }

      if (String(newPassword || "").length < 6) {
        return res.status(400).json({
          error: "New password must be at least 6 characters.",
        });
      }

      await User.updateOne(
        { id: req.user.id },
        { $set: { passwordHash: hashPassword(newPassword) } }
      );

      await ResetToken.deleteOne({ email: req.user.email });

      await recordActivity(req, {
        action: "PASSWORD_CHANGED",
        category: "authentication",
        description: "The user changed their account password.",
      });

      return res.json({
        message: "Password updated successfully.",
      });
    })
  );

  // ==================== Blocking ====================

  router.get(
    "/users/blocked",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const ids = req.user.blockedUsers || [];

      const blockedUsers = await User.find({
        id: { $in: ids },
        status: "active",
      })
        .select("id name avatarColor")
        .lean();

      return res.json({
        blocked: blockedUsers.map((user) => ({
          id: user.id,
          name: user.name,
          avatarColor: user.avatarColor,
        })),
      });
    })
  );

  router.post(
    "/users/block",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const targetId = req.body?.targetUserId;

      if (
        !targetId ||
        targetId === req.user.id ||
        targetId === "blinkbot"
      ) {
        return res.status(400).json({
          error: "Invalid user to block.",
        });
      }

      const target = await User.findOne({
        id: targetId,
        status: "active",
      }).lean();

      if (!target || target.role === "admin") {
        return res.status(404).json({ error: "User not found." });
      }

      const alreadyBlocked = (req.user.blockedUsers || []).includes(targetId);

      if (!alreadyBlocked) {
        await User.updateOne(
          { id: req.user.id },
          { $addToSet: { blockedUsers: targetId } }
        );

        await Friendship.deleteMany({
          $or: [
            { userIds: { $all: [req.user.id, targetId] } },
            { user1Id: req.user.id, user2Id: targetId },
            { user1Id: targetId, user2Id: req.user.id },
          ],
        });

        await FriendRequest.updateMany(
          {
            status: "pending",
            $or: [
              { senderId: req.user.id, recipientId: targetId },
              { senderId: targetId, recipientId: req.user.id },
            ],
          },
          { $set: { status: "cancelled", updatedAt: now() } }
        );

        await recordActivity(req, {
          action: "USER_BLOCKED",
          category: "safety",
          description: `${req.user.name} blocked ${target.name}.`,
          targetUserId: target.id,
          targetUserName: target.name,
        });
      }

      const updatedUser = await User.findOne({ id: req.user.id }).lean();

      return res.json({ user: sanitizeUser(updatedUser) });
    })
  );

  router.delete(
    "/users/block/:targetId",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const targetId = req.params.targetId;
      const wasBlocked = (req.user.blockedUsers || []).includes(targetId);

      const target = await User.findOne({ id: targetId }).lean();

      await User.updateOne(
        { id: req.user.id },
        { $pull: { blockedUsers: targetId } }
      );

      if (wasBlocked) {
        await recordActivity(req, {
          action: "USER_UNBLOCKED",
          category: "safety",
          description: `A user was unblocked by ${req.user.name}.`,
          targetUserId: targetId,
          targetUserName: target?.name || "Unknown user",
        });
      }

      const updatedUser = await User.findOne({ id: req.user.id }).lean();

      return res.json({ user: sanitizeUser(updatedUser) });
    })
  );

  // ==================== Account Deletion (Soft Delete) ====================

  router.delete(
    "/users/account",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      if (isDemoAccount(req.user)) {
        return res.status(403).json(
          demoAccountError("delete their account")
        );
      }

      if (req.user.role === "admin") {
        return res.status(403).json({
          error: "Admin accounts cannot be deleted.",
        });
      }

      if (req.user.status !== "active") {
        return res.status(400).json({
          error: "This account is not active.",
        });
      }

      await User.updateOne(
        { id: req.user.id },
        { $set: { status: "deleted", deletedAt: now() } }
      );

      disconnectUser(req.user.id, "account_deleted");
      await ResetToken.deleteOne({ email: req.user.email });

      await recordActivity(req, {
        action: "ACCOUNT_DELETED",
        category: "account",
        description: `${req.user.name} deleted their account.`,
        targetUserId: req.user.id,
        targetUserName: req.user.name,
        metadata: { deletionType: "soft_delete" },
      });

      return res.json({
        success: true,
        message: "Your account has been deleted successfully.",
      });
    })
  );

  // ==================== User Directory ====================

  router.get(
    "/users/directory",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const myId = req.user.id;

      const [users, friendships, requests] = await Promise.all([
        User.find({
          id: { $ne: myId },
          role: { $ne: "admin" },
          status: "active",
          blockedUsers: { $ne: myId },
        }).lean(),
        Friendship.find({
          $or: [
            { userIds: myId },
            { user1Id: myId },
            { user2Id: myId },
          ],
        }).lean(),
        FriendRequest.find({
          status: "pending",
          $or: [
            { senderId: myId },
            { recipientId: myId },
          ],
        }).lean(),
      ]);

      const myBlocked = req.user.blockedUsers || [];
      const list = users
        .filter((user) => !myBlocked.includes(user.id))
        .map((user) => {
          const friendship = friendships.find((f) =>
            Array.isArray(f.userIds)
              ? f.userIds.includes(myId) && f.userIds.includes(user.id)
              : (
                (f.user1Id === myId && f.user2Id === user.id) ||
                (f.user1Id === user.id && f.user2Id === myId)
              )
          );

          const sentRequest = requests.find(
            (r) =>
              r.senderId === myId &&
              r.recipientId === user.id
          );

          const receivedRequest = requests.find(
            (r) =>
              r.senderId === user.id &&
              r.recipientId === myId
          );

          return {
            id: user.id,
            name: user.name,
            country: user.country || "",
            city: user.city || "",
            bio: user.bio || "",
            avatar: user.avatar || null,
            avatarUrl: user.avatarUrl || null,
            avatarColor: user.avatarColor,
            topic: user.preferences?.topic || "Any",
            online: isShownOnline(user),
            friendStatus: friendship
              ? "friends"
              : sentRequest
                ? "request_sent"
                : receivedRequest
                  ? "request_received"
                  : "none",
          };
        });

      return res.json({ users: list });
    })
  );

  // ==================== Friends ====================

  router.get(
    "/friends/my-code",
    requireAuth,
    requireUserOnly,
    (req, res) => {
      res.json({ friendCode: req.user.friendCode || null });
    }
  );

  router.get(
    "/friends/find/:friendCode",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const friendCode = String(
        req.params.friendCode || ""
      ).trim().toUpperCase();

      if (!/^BM-[A-HJ-NP-Z2-9]{6}$/.test(friendCode)) {
        return res.status(400).json({
          error: "Please enter a valid BlinkMeet Friend ID.",
        });
      }

      const foundUser = await User.findOne({
        friendCode,
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      if (!foundUser || foundUser.id === req.user.id) {
        return res.status(404).json({
          error: "No matching user found. Check the Friend ID.",
        });
      }

      if (hasBlockedEither(req.user, foundUser)) {
        return res.status(404).json({
          error: "No matching user found. Check the Friend ID.",
        });
      }

      const [friendship, sentRequest, receivedRequest] =
        await Promise.all([
          areFriends(req.user.id, foundUser.id),
          FriendRequest.exists({
            senderId: req.user.id,
            recipientId: foundUser.id,
            status: "pending",
          }),
          FriendRequest.exists({
            senderId: foundUser.id,
            recipientId: req.user.id,
            status: "pending",
          }),
        ]);

      return res.json({
        user: getFriendProfile(foundUser),
        friendStatus: friendship
          ? "friends"
          : sentRequest
            ? "request_sent"
            : receivedRequest
              ? "request_received"
              : "none",
      });
    })
  );

  router.get(
    "/friends",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const friendships = await Friendship.find({
        $or: [
          { userIds: req.user.id },
          { user1Id: req.user.id },
          { user2Id: req.user.id },
        ],
      }).lean();

      const friendIds = friendships.map((friendship) => {
        if (Array.isArray(friendship.userIds)) {
          return friendship.userIds.find((id) => id !== req.user.id);
        }

        return friendship.user1Id === req.user.id
          ? friendship.user2Id
          : friendship.user1Id;
      }).filter(Boolean);

      const users = await User.find({
        id: { $in: friendIds },
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      const userMap = new Map(users.map((user) => [user.id, user]));

      const friends = friendships.map((friendship) => {
        const friendId = Array.isArray(friendship.userIds)
          ? friendship.userIds.find((id) => id !== req.user.id)
          : friendship.user1Id === req.user.id
            ? friendship.user2Id
            : friendship.user1Id;

        const friend = userMap.get(friendId);

        if (!friend || hasBlockedEither(req.user, friend)) return null;

        return {
          friendshipId: friendship.id,
          ...getFriendProfile(friend),
          friendsSince: friendship.createdAt,
        };
      }).filter(Boolean);

      return res.json({ friends });
    })
  );

  router.get(
    "/friends/requests",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const requests = await FriendRequest.find({
        status: "pending",
        $or: [
          { senderId: req.user.id },
          { recipientId: req.user.id },
        ],
      }).sort({ createdAt: -1 }).lean();

      const otherIds = requests.map((request) =>
        request.senderId === req.user.id
          ? request.recipientId
          : request.senderId
      );

      const users = await User.find({
        id: { $in: otherIds },
        status: "active",
        role: { $ne: "admin" },
      }).lean();

      const userMap = new Map(users.map((user) => [user.id, user]));
      const incoming = [];
      const outgoing = [];

      for (const request of requests) {
        const otherId = request.senderId === req.user.id
          ? request.recipientId
          : request.senderId;

        const otherUser = userMap.get(otherId);

        if (!otherUser || hasBlockedEither(req.user, otherUser)) {
          continue;
        }

        const item = {
          ...request,
          user: getFriendProfile(otherUser),
        };

        if (request.recipientId === req.user.id) {
          incoming.push(item);
        } else {
          outgoing.push(item);
        }
      }

      return res.json({ incoming, outgoing });
    })
  );

  router.post(
    "/friends/requests",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const recipientId = String(req.body?.recipientId || "");

      if (!recipientId || recipientId === req.user.id) {
        return res.status(400).json({
          error: "Invalid friend request recipient.",
        });
      }

      const recipient = await User.findOne({
        id: recipientId,
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      if (!recipient) {
        return res.status(404).json({ error: "User not found." });
      }

      if (hasBlockedEither(req.user, recipient)) {
        return res.status(403).json({
          error: "You cannot send a friend request to this user.",
        });
      }

      if (await areFriends(req.user.id, recipientId)) {
        return res.status(409).json({
          error: "You are already friends.",
        });
      }

      const existingRequest = await FriendRequest.findOne({
        status: "pending",
        $or: [
          { senderId: req.user.id, recipientId },
          { senderId: recipientId, recipientId: req.user.id },
        ],
      }).lean();

      if (existingRequest) {
        return res.status(409).json({
          error:
            existingRequest.senderId === req.user.id
              ? "Friend request already sent."
              : "This user has already sent you a request. Check your incoming requests.",
        });
      }

      const createdAt = now();

      const request = {
        id: makeId("friend"),
        senderId: req.user.id,
        recipientId,
        status: "pending",
        createdAt,
        updatedAt: createdAt,
      };

      await FriendRequest.create(request);

      await createNotification({
        userId: recipientId,
        type: "friend_request",
        title: "New Friend Request",
        body: `${req.user.name} sent you a friend request.`,
        link: "/friend-requests",
        createdAt,
      });

      await recordActivity(req, {
        action: "FRIEND_REQUEST_SENT",
        category: "friends",
        description:
          `${req.user.name} sent a friend request to ${recipient.name}.`,
        targetUserId: recipient.id,
        targetUserName: recipient.name,
        metadata: { requestId: request.id },
      });

      return res.status(201).json({
        message: "Friend request sent successfully.",
        request,
      });
    })
  );

  router.patch(
    "/friends/requests/:id/accept",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const request = await FriendRequest.findOne({
        id: req.params.id,
        recipientId: req.user.id,
        status: "pending",
      }).lean();

      if (!request) {
        return res.status(404).json({
          error: "Friend request not found.",
        });
      }

      const sender = await User.findOne({
        id: request.senderId,
        status: "active",
        role: { $ne: "admin" },
      }).lean();

      if (!sender) {
        return res.status(404).json({
          error: "The requesting user is no longer available.",
        });
      }

      if (hasBlockedEither(req.user, sender)) {
        return res.status(403).json({
          error: "This friend request cannot be accepted.",
        });
      }

      const updatedAt = now();

      await FriendRequest.updateOne(
        { id: request.id, status: "pending" },
        { $set: { status: "accepted", updatedAt } }
      );

      if (!(await areFriends(req.user.id, sender.id))) {
        await Friendship.create({
          id: makeId("friends"),
          userIds: [req.user.id, sender.id],
          createdAt: updatedAt,
        });
      }

      await createNotification({
        userId: sender.id,
        type: "friend_accepted",
        title: "Friend Request Accepted",
        body: `${req.user.name} accepted your friend request.`,
        link: "/friends",
        createdAt: updatedAt,
      });

      await recordActivity(req, {
        action: "FRIEND_REQUEST_ACCEPTED",
        category: "friends",
        description:
          `${req.user.name} accepted ${sender.name}'s friend request.`,
        targetUserId: sender.id,
        targetUserName: sender.name,
        metadata: { requestId: request.id },
      });

      return res.json({
        message: "Friend request accepted.",
        friend: getFriendProfile(sender),
      });
    })
  );

  router.patch(
    "/friends/requests/:id/reject",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const request = await FriendRequest.findOne({
        id: req.params.id,
        recipientId: req.user.id,
        status: "pending",
      }).lean();

      if (!request) {
        return res.status(404).json({
          error: "Friend request not found.",
        });
      }

      await FriendRequest.updateOne(
        { id: request.id },
        { $set: { status: "rejected", updatedAt: now() } }
      );

      const sender = await User.findOne({
        id: request.senderId,
      }).lean();

      await recordActivity(req, {
        action: "FRIEND_REQUEST_REJECTED",
        category: "friends",
        description: `${req.user.name} rejected a friend request.`,
        targetUserId: sender?.id || request.senderId,
        targetUserName: sender?.name || "Unknown user",
        metadata: { requestId: request.id },
      });

      return res.json({ message: "Friend request rejected." });
    })
  );

  router.delete(
    "/friends/requests/:id",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const request = await FriendRequest.findOne({
        id: req.params.id,
        senderId: req.user.id,
        status: "pending",
      }).lean();

      if (!request) {
        return res.status(404).json({
          error: "Friend request not found.",
        });
      }

      await FriendRequest.updateOne(
        { id: request.id },
        { $set: { status: "cancelled", updatedAt: now() } }
      );

      await recordActivity(req, {
        action: "FRIEND_REQUEST_CANCELLED",
        category: "friends",
        description: `${req.user.name} cancelled a friend request.`,
        targetUserId: request.recipientId,
      });

      return res.json({ message: "Friend request cancelled." });
    })
  );

  router.delete(
    "/friends/:friendId",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const friendId = req.params.friendId;

      const friendship = await Friendship.findOne({
        $or: [
          { userIds: { $all: [req.user.id, friendId] } },
          { user1Id: req.user.id, user2Id: friendId },
          { user1Id: friendId, user2Id: req.user.id },
        ],
      }).lean();

      if (!friendship) {
        return res.status(404).json({
          error: "Friendship not found.",
        });
      }

      await Friendship.deleteOne({ id: friendship.id });

      const friend = await User.findOne({ id: friendId }).lean();

      await recordActivity(req, {
        action: "FRIEND_REMOVED",
        category: "friends",
        description: `${req.user.name} removed a friend.`,
        targetUserId: friendId,
        targetUserName: friend?.name || "Unknown user",
      });

      return res.json({ message: "Friend removed successfully." });
    })
  );

  // ==================== Notifications ====================

  router.get(
    "/notifications",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const items = await Notification.find({
        userId: req.user.id,
      }).sort({ createdAt: -1 }).lean();

      return res.json({
        notifications: items,
        unreadCount: items.filter((item) => !item.read).length,
      });
    })
  );

  router.patch(
    "/notifications/read-all",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const result = await Notification.updateMany(
        { userId: req.user.id, read: false },
        { $set: { read: true } }
      );

      if (result.modifiedCount > 0) {
        await recordActivity(req, {
          action: "NOTIFICATIONS_MARKED_READ",
          category: "notifications",
          description:
            `${req.user.name} marked notifications as read.`,
          metadata: { updatedCount: result.modifiedCount },
        });
      }

      return res.json({ ok: true });
    })
  );

  // ==================== Profile Views ====================

  router.get(
    "/profile-views",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const views = await ProfileView.find({
        viewedUserId: req.user.id,
      }).sort({ createdAt: -1 }).lean();

      const viewerIds = [...new Set(views.map((view) => view.viewerId))];

      const viewers = await User.find({
        id: { $in: viewerIds },
        status: "active",
      }).lean();

      const viewerMap = new Map(viewers.map((user) => [user.id, user]));

      const result = views.map((view) => {
        const viewer = viewerMap.get(view.viewerId);

        if (!viewer) return null;

        return {
          id: view.id,
          createdAt: view.createdAt,
          viewer: {
            id: viewer.id,
            name: viewer.name,
            country: viewer.country || "",
            city: viewer.city || "",
            bio: viewer.bio || "",
            avatarColor: viewer.avatarColor,
            avatar: viewer.avatar || null,
            avatarUrl: viewer.avatarUrl || null,
            online: isShownOnline(viewer),
          },
        };
      }).filter(Boolean);

      return res.json({ views: result });
    })
  );

  router.post(
    "/profile-views/:targetId",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const target = await User.findOne({
        id: req.params.targetId,
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      if (!target || target.id === req.user.id) {
        return res.status(400).json({
          error: "Invalid profile target.",
        });
      }

      const createdAt = now();

      await ProfileView.findOneAndUpdate(
        {
          viewedUserId: target.id,
          viewerId: req.user.id,
        },
        {
          $set: { createdAt },
          $setOnInsert: {
            id: makeId("view"),
            viewedUserId: target.id,
            viewerId: req.user.id,
          },
        },
        { upsert: true, returnDocument: "after" }
      );

      const loc = [req.user.city, req.user.country]
        .filter(Boolean)
        .join(", ");

      await createNotification({
        userId: target.id,
        type: "profile_view",
        title: "Profile Viewed",
        body:
          `${req.user.name}${loc ? ` (${loc})` : ""} viewed your profile.`,
        link: "/profile-views",
        createdAt,
      });

      await recordActivity(req, {
        action: "PROFILE_VIEWED",
        category: "profile",
        description:
          `${req.user.name} viewed ${target.name}'s profile.`,
        targetUserId: target.id,
        targetUserName: target.name,
      });

      return res.json({ ok: true });
    })
  );

  // ==================== Direct Messages ====================

  router.get(
    "/messages",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const myId = req.user.id;

      const allMine = await DirectMessage.find({
        $or: [
          { senderId: myId },
          { recipientId: myId },
        ],
      }).sort({ createdAt: 1 }).lean();

      const peers = await User.find({
        id: { $ne: myId },
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      const peerResults = peers
        .filter((user) =>
          !(req.user.blockedUsers || []).includes(user.id) &&
          !(user.blockedUsers || []).includes(myId)
        )
        .map((user) => {
          const thread = allMine.filter(
            (message) =>
              message.senderId === user.id ||
              message.recipientId === user.id
          );

          const lastMessage = thread[thread.length - 1] || null;

          const unreadCount = thread.filter(
            (message) =>
              message.recipientId === myId && !message.read
          ).length;

          return {
            id: user.id,
            name: user.name,
            country: user.country || "",
            city: user.city || "",
            avatar: user.avatar || null,
            avatarUrl: user.avatarUrl || null,
            avatarColor: user.avatarColor,
            online: isShownOnline(user),
            lastMessage,
            unreadCount,
          };
        });

      const unreadTotal = allMine.filter(
        (message) =>
          message.recipientId === myId && !message.read
      ).length;

      return res.json({
        peers: peerResults,
        messages: allMine,
        unreadTotal,
      });
    })
  );

  router.post(
    "/messages",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const { recipientId, text } = req.body || {};

      const cleanText = String(text || "")
        .trim()
        .slice(0, 1000);

      if (!recipientId || !cleanText) {
        return res.status(400).json({
          error: "Recipient and message text are required.",
        });
      }

      const recipient = await User.findOne({
        id: recipientId,
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      if (!recipient) {
        return res.status(404).json({
          error: "Recipient not found.",
        });
      }

      if (hasBlockedEither(req.user, recipient)) {
        return res.status(403).json({
          error: "You cannot message this user.",
        });
      }

      const msg = {
        id: makeId("dm"),
        senderId: req.user.id,
        recipientId,
        text: await filterText(cleanText),
        read: false,
        createdAt: now(),
      };

      await DirectMessage.create(msg);

      for (const sid of runtimeState.onlineUsers.get(recipientId) || []) {
        runtimeState.io?.to(sid).emit("dm:new", { senderId: req.user.id });
      }

      await createNotification({
        userId: recipientId,
        type: "message",
        title: "New Message",
        body: `${req.user.name}: ${msg.text.slice(0, 60)}`,
        link: "/messages",
        createdAt: msg.createdAt,
      });

      await recordActivity(req, {
        action: "MESSAGE_SENT",
        category: "messages",
        description:
          `${req.user.name} sent a direct message to ${recipient.name}.`,
        targetUserId: recipient.id,
        targetUserName: recipient.name,
        metadata: { messageId: msg.id },
      });

      return res.status(201).json({ message: msg });
    })
  );

  router.patch(
    "/messages/read/:peerId",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const result = await DirectMessage.updateMany(
        {
          recipientId: req.user.id,
          senderId: req.params.peerId,
          read: false,
        },
        { $set: { read: true } }
      );

      if (result.modifiedCount > 0) {
        const peer = await User.findOne({
          id: req.params.peerId,
        }).lean();

        await recordActivity(req, {
          action: "MESSAGES_READ",
          category: "messages",
          description:
            `${req.user.name} read messages from ${peer?.name || "another user"}.`,
          targetUserId: peer?.id || req.params.peerId,
          targetUserName: peer?.name || "Unknown user",
          metadata: { messagesRead: result.modifiedCount },
        });
      }

      return res.json({ ok: true });
    })
  );

  // ==================== Safety Reports ====================

  router.post(
    "/reports",
    requireAuth,
    requireUserOnly,
    asyncHandler(async (req, res) => {
      const { reportedUserId, reason, details } = req.body || {};

      if (!reportedUserId || !reason) {
        return res.status(400).json({
          error: "Reported user and reason are required.",
        });
      }

      const reportedUser = await User.findOne({
        id: reportedUserId,
        role: { $ne: "admin" },
        status: "active",
      }).lean();

      if (!reportedUser || reportedUser.id === req.user.id) {
        return res.status(400).json({
          error: "Invalid reported user.",
        });
      }

      const report = {
        id: makeId("rep", 6),
        reporterId: req.user.id,
        reportedUserId,
        reason: String(reason).slice(0, 120),
        details: String(details || "").slice(0, 500),
        status: "open",
        actionTaken: null,
        createdAt: now(),
      };

      await Report.create(report);

      await recordActivity(req, {
        action: "USER_REPORTED",
        category: "safety",
        description:
          `${req.user.name} submitted a report about ${reportedUser.name}.`,
        targetUserId: reportedUser.id,
        targetUserName: reportedUser.name,
        metadata: {
          reportId: report.id,
          reason: report.reason,
        },
      });

      return res.status(201).json({ report });
    })
  );

  // ==================== Contact ====================

  router.post(
    "/contact",
    asyncHandler(async (req, res) => {
      const { name, email, subject, message } = req.body || {};

      if (!name || !email || !message) {
        return res.status(400).json({
          error: "Name, email, and message are required.",
        });
      }

      const entry = {
        id: makeId("msg", 6),
        name: String(name).slice(0, 80),
        email: String(email).slice(0, 120),
        subject: String(subject || "General Inquiry").slice(0, 120),
        message: String(message).slice(0, 1000),
        createdAt: now(),
      };

      await Contact.create(entry);

      await recordActivity(req, {
        action: "CONTACT_SUBMITTED",
        category: "support",
        description: `${entry.name} submitted a contact inquiry.`,
        actorName: entry.name,
        actorEmail: entry.email,
        actorRole: "visitor",
        metadata: {
          contactId: entry.id,
          subject: entry.subject,
        },
      });

      return res.status(201).json({
        message: "Thank you! Your inquiry has been received.",
        id: entry.id,
      });
    })
  );

  // ==================== Admin Overview ====================

  router.get(
    "/admin/overview",
    requireAuth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const [
        registeredUsers,
        activeAccounts,
        openReports,
        settings,
      ] = await Promise.all([
        User.countDocuments({}),
        User.countDocuments({ status: "active" }),
        Report.countDocuments({ status: "open" }),
        getPlatformSettings(),
      ]);

      return res.json({
        stats: {
          registeredUsers,
          activeAccounts,
          onlineUsers: runtimeState.onlineUsers.size,
          activeConversations: runtimeState.activeRooms.size,
          waitingInQueue: runtimeState.waitingQueue.length,
          openReports,
        },
        settings,
        activeRooms: Array.from(
          runtimeState.activeRooms.values()
        ).map((room) => ({
          id: room.id,
          participantCount: room.users.length,
          isBotRoom: Boolean(room.isBotRoom),
          messageCount: room.messages.length,
          createdAt: room.createdAt,
        })),
      });
    })
  );

  // ==================== Admin Users ====================

  router.get(
    "/admin/users",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const q = escapeRegex(String(req.query.q || "").trim());

      const filter = q
        ? {
          $or: [
            { name: { $regex: q, $options: "i" } },
            { email: { $regex: q, $options: "i" } },
            { city: { $regex: q, $options: "i" } },
            { country: { $regex: q, $options: "i" } },
          ],
        }
        : {};

      const users = await User.find(filter).lean();

      return res.json({
        users: users.map((user) => ({
          ...sanitizeUser(user),
          online: runtimeState.onlineUsers.has(user.id),
        })),
      });
    })
  );

  router.patch(
    "/admin/users/:id/status",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const { status } = req.body || {};

      if (!["active", "suspended", "banned"].includes(status)) {
        return res.status(400).json({
          error: "Invalid account status.",
        });
      }

      const target = await User.findOne({
        id: req.params.id,
      }).lean();

      if (!target) {
        return res.status(404).json({ error: "User not found." });
      }

      if (target.id === req.user.id) {
        return res.status(400).json({
          error: "You cannot change your own status.",
        });
      }

      if (target.status === "deleted") {
        return res.status(403).json({
          error: "Deleted accounts cannot be changed here.",
        });
      }

      const previousStatus = target.status;

      if (previousStatus === status) {
        return res.json({ user: sanitizeUser(target) });
      }

      const updatedUser = await User.findOneAndUpdate(
        { id: target.id },
        { $set: { status } },
        { returnDocument: "after" }
      ).lean();

      if (status !== "active") {
        disconnectUser(target.id, `account_${status}`);
      }

      await recordActivity(req, {
        action: "ADMIN_USER_STATUS_CHANGED",
        category: "admin",
        description:
          `${req.user.name} changed ${target.name}'s account status from ${previousStatus} to ${status}.`,
        targetUserId: target.id,
        targetUserName: target.name,
        metadata: {
          previousStatus,
          newStatus: status,
        },
      });

      return res.json({ user: sanitizeUser(updatedUser) });
    })
  );

  // ==================== Admin Reports ====================

  router.get(
    "/admin/reports",
    requireAuth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const reports = await Report.find({})
        .sort({ createdAt: -1 })
        .lean();

      const ids = [
        ...new Set(
          reports.flatMap((report) => [
            report.reporterId,
            report.reportedUserId,
          ])
        ),
      ];

      const users = await User.find({ id: { $in: ids } })
        .select("id name")
        .lean();

      const userMap = new Map(users.map((user) => [user.id, user]));

      const enriched = reports.map((report) => ({
        ...report,
        reporterName:
          userMap.get(report.reporterId)?.name || report.reporterId,
        reportedUserName:
          userMap.get(report.reportedUserId)?.name ||
          report.reportedUserId,
      }));

      return res.json({ reports: enriched });
    })
  );

  router.patch(
    "/admin/reports/:id",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const { status, actionTaken } = req.body || {};

      const report = await Report.findOne({
        id: req.params.id,
      }).lean();

      if (!report) {
        return res.status(404).json({ error: "Report not found." });
      }

      const previousStatus = report.status;
      const previousActionTaken = report.actionTaken;

      if (status && ![
        "open",
        "reviewed",
        "resolved",
        "dismissed",
      ].includes(status)) {
        return res.status(400).json({
          error: "Invalid report status.",
        });
      }

      const updates = {};

      if (status) updates.status = status;

      if (typeof actionTaken === "string") {
        updates.actionTaken = actionTaken.slice(0, 500);
      }

      const updatedReport = Object.keys(updates).length
        ? await Report.findOneAndUpdate(
          { id: report.id },
          { $set: updates },
          { returnDocument: "after" }
        ).lean()
        : report;

      if (
        previousStatus !== updatedReport.status ||
        previousActionTaken !== updatedReport.actionTaken
      ) {
        const reportedUser = await User.findOne({
          id: report.reportedUserId,
        }).lean();

        await recordActivity(req, {
          action: "ADMIN_REPORT_UPDATED",
          category: "admin",
          description: `${req.user.name} updated report ${report.id}.`,
          targetUserId: reportedUser?.id || report.reportedUserId,
          targetUserName: reportedUser?.name || "Unknown user",
          metadata: {
            reportId: report.id,
            previousStatus,
            newStatus: updatedReport.status,
            actionTaken: updatedReport.actionTaken,
          },
        });
      }

      return res.json({ report: updatedReport });
    })
  );

  // ==================== Admin Settings ====================

  router.patch(
    "/admin/settings",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const {
        maxMessagesPerMinute,
        allowNewRegistrations,
        maintenanceMode,
        profanityFilterEnabled,
      } = req.body || {};

      const settings = await getPlatformSettings();
      const previousSettings = { ...settings };
      const updates = {};

      if (
        typeof maxMessagesPerMinute === "number" &&
        maxMessagesPerMinute >= 5
      ) {
        updates.maxMessagesPerMinute = maxMessagesPerMinute;
      }

      if (typeof allowNewRegistrations === "boolean") {
        updates.allowNewRegistrations = allowNewRegistrations;
      }

      if (typeof maintenanceMode === "boolean") {
        updates.maintenanceMode = maintenanceMode;
      }

      if (typeof profanityFilterEnabled === "boolean") {
        updates.profanityFilterEnabled = profanityFilterEnabled;
      }

      const updatedSettings = await Setting.findOneAndUpdate(
        { key: "platform" },
        { $set: updates },
        { returnDocument: "after", upsert: true }
      ).lean();

      const changedSettings = Object.keys(updates).filter(
        (key) => previousSettings[key] !== updatedSettings[key]
      );

      if (changedSettings.length > 0) {
        await recordActivity(req, {
          action: "ADMIN_SETTINGS_UPDATED",
          category: "admin",
          description: `${req.user.name} updated platform settings.`,
          metadata: { changedSettings },
        });
      }

      return res.json({ settings: updatedSettings });
    })
  );

  // ==================== Admin Activity Logs ====================

  router.get(
    "/admin/activities",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const q = escapeRegex(String(req.query.q || "").trim().toLowerCase());
      const role = String(req.query.role || "all").toLowerCase();
      const category = String(req.query.category || "all").toLowerCase();
      const status = String(req.query.status || "all").toLowerCase();
      const from = String(req.query.from || "");
      const to = String(req.query.to || "");

      const page = Math.max(
        1,
        parseInt(req.query.page, 10) || 1
      );

      const limit = Math.min(
        100,
        Math.max(1, parseInt(req.query.limit, 10) || 20)
      );

      const filter = {};

      if (role !== "all") filter.actorRole = role;
      if (category !== "all") filter.category = category;
      if (status !== "all") filter.status = status;

      if (from || to) {
        filter.createdAt = {};

        if (from) {
          const fromDate = new Date(`${from}T00:00:00.000Z`);

          if (!Number.isNaN(fromDate.getTime())) {
            filter.createdAt.$gte = fromDate;
          }
        }

        if (to) {
          const toDate = new Date(`${to}T23:59:59.999Z`);

          if (!Number.isNaN(toDate.getTime())) {
            filter.createdAt.$lte = toDate;
          }
        }

        if (!Object.keys(filter.createdAt).length) {
          delete filter.createdAt;
        }
      }

      if (q) {
        filter.$or = [
          { actorName: { $regex: q, $options: "i" } },
          { actorEmail: { $regex: q, $options: "i" } },
          { actorRole: { $regex: q, $options: "i" } },
          { action: { $regex: q, $options: "i" } },
          { category: { $regex: q, $options: "i" } },
          { description: { $regex: q, $options: "i" } },
          { targetUserName: { $regex: q, $options: "i" } },
          { targetUserId: { $regex: q, $options: "i" } },
        ];
      }

      const [total, activities, adminActivities, userActivities, failedActivities] =
        await Promise.all([
          Activity.countDocuments(filter),
          Activity.find(filter)
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
          Activity.countDocuments({ ...filter, actorRole: "admin" }),
          Activity.countDocuments({ ...filter, actorRole: "user" }),
          Activity.countDocuments({ ...filter, status: "failed" }),
        ]);

      const totalPages = Math.ceil(total / limit);

      return res.json({
        activities,
        summary: {
          total,
          adminActivities,
          userActivities,
          failedActivities,
        },
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
        filters: {
          q,
          role,
          category,
          status,
          from,
          to,
        },
      });
    })
  );

  // ==================== Multer Error Handler ====================

  router.use((error, _req, res, next) => {
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          error: "Profile image must be 5MB or smaller.",
        });
      }

      return res.status(400).json({
        error: error.message,
      });
    }

    if (
      error?.message ===
      "Only JPG, PNG and WEBP images are allowed."
    ) {
      return res.status(400).json({
        error: error.message,
      });
    }

    return next(error);
  });

  return router;
}
