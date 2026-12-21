
import mongoose from "mongoose";

const friendRequestSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
    },

    senderId: {
      type: String,
      required: true,
      index: true,
    },

    recipientId: {
      type: String,
      required: true,
      index: true,
    },

    status: {
      type: String,
      default: "pending",
    },

    createdAt: {
      type: Date,
      default: Date.now,
    },

    updatedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    collection: "friendRequests",
    strict: false,
    versionKey: false,
  }
);

export default mongoose.models.FriendRequest ||
  mongoose.model("FriendRequest", friendRequestSchema);
