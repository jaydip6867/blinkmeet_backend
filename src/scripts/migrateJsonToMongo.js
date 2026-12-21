
import "dotenv/config";

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

import { connectDB } from "../config/database.js";

import User from "../models/User.js";
import Notification from "../models/Notification.js";
import DirectMessage from "../models/DirectMessage.js";
import ProfileView from "../models/ProfileView.js";
import Report from "../models/Report.js";
import Contact from "../models/Contact.js";
import ResetToken from "../models/ResetToken.js";
import FriendRequest from "../models/FriendRequest.js";
import Friendship from "../models/Friendship.js";
import Activity from "../models/Activity.js";
import Setting from "../models/Setting.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, "..", "..", "data", "db.json");

function createStableId(value, prefix) {
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 20);

  return `${prefix}-${hash}`;
}

async function migrateCollection(Model, records, name, filterField = "id") {
  if (!Array.isArray(records) || records.length === 0) {
    console.log(`${name}: No records to migrate.`);
    return;
  }

  const operations = records.map((record) => {
    const document = { ...record };

    if (!document[filterField]) {
      document[filterField] = createStableId(document, name);
    }

    return {
      updateOne: {
        filter: { [filterField]: document[filterField] },
        update: { $setOnInsert: document },
        upsert: true,
      },
    };
  });

  const result = await Model.bulkWrite(operations, { ordered: false });

  console.log(
    `${name}: ${result.upsertedCount} inserted, existing records preserved.`
  );
}

async function migrateResetTokens(resetTokens) {
  if (!resetTokens || typeof resetTokens !== "object") {
    console.log("Reset tokens: No records to migrate.");
    return;
  }

  const entries = Array.isArray(resetTokens)
    ? resetTokens.map((token) => [token.email, token])
    : Object.entries(resetTokens);

  const operations = entries
    .filter(([email, token]) => email && token && typeof token === "object")
    .map(([email, token]) => {
      const document = {
        ...token,
        email: String(token.email || email).toLowerCase(),
      };

      return {
        updateOne: {
          filter: { email: document.email },
          update: { $setOnInsert: document },
          upsert: true,
        },
      };
    });

  if (operations.length === 0) {
    console.log("Reset tokens: No records to migrate.");
    return;
  }

  const result = await ResetToken.bulkWrite(operations, {
    ordered: false,
  });

  console.log(
    `Reset tokens: ${result.upsertedCount} inserted, existing records preserved.`
  );
}

async function migrate() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      throw new Error(`JSON database not found: ${DB_PATH}`);
    }

    const rawData = fs.readFileSync(DB_PATH, "utf-8");
    const data = JSON.parse(rawData);

    await connectDB();

    console.log("\nStarting BlinkMeet data migration...\n");

    await migrateCollection(User, data.users, "Users", "id");

    await migrateCollection(
      Notification,
      data.notifications,
      "Notifications",
      "id"
    );

    await migrateCollection(
      DirectMessage,
      data.directMessages,
      "Direct messages",
      "id"
    );

    await migrateCollection(
      ProfileView,
      data.profileViews,
      "Profile views",
      "id"
    );

    await migrateCollection(Report, data.reports, "Reports", "id");

    await migrateCollection(Contact, data.contacts, "Contacts", "id");

    await migrateResetTokens(data.resetTokens);

    await migrateCollection(
      FriendRequest,
      data.friendRequests,
      "Friend requests",
      "id"
    );

    await migrateCollection(
      Friendship,
      data.friendships,
      "Friendships",
      "id"
    );

    await migrateCollection(
      Activity,
      data.activities,
      "Activities",
      "id"
    );

    if (data.settings && typeof data.settings === "object") {
      await Setting.updateOne(
        { key: "platform" },
        {
          $setOnInsert: {
            key: "platform",
            ...data.settings,
          },
        },
        { upsert: true }
      );

      console.log("Settings: Migrated or already present.");
    }

    console.log("\nBlinkMeet migration completed successfully!");
    console.log("Your original db.json file has not been changed.");
  } catch (error) {
    console.error("\nMigration failed:", error);
    process.exitCode = 1;
  } finally {
    const mongoose = await import("mongoose");
    await mongoose.default.disconnect();
  }
}

migrate();
