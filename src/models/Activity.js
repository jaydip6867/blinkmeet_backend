
import mongoose from "mongoose";

const activitySchema = new mongoose.Schema(
  {
    userAgent: { type: String, default: null },
    ipAddress: { type: String, default: null },
    targetUserName: { type: String, default: null },
    actorRole: { type: String, default: "guest" },
    actorEmail: { type: String, default: null },
    actorName: { type: String, default: "Unknown visitor" },
    id: { type: String, default: null },
    actorId: {
      type: String,
      default: null,
    },

    action: {
      type: String,
      required: true,
    },

    category: {
      type: String,
      default: "system",
    },

    description: {
      type: String,
      default: "",
    },

    targetUserId: {
      type: String,
      default: null,
    },

    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },

    status: {
      type: String,
      default: "success",
    },

    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    collection: "activities",
    versionKey: false,
  }
);

export default mongoose.models.Activity ||
  mongoose.model("Activity", activitySchema);
