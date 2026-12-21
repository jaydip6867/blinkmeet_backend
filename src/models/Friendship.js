
import mongoose from "mongoose";

const friendshipSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    userIds: { type: [String], default: [] },
    user1Id: { type: String, index: true },
    user2Id: { type: String, index: true },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "friendships", strict: false, versionKey: false }
);

export default mongoose.models.Friendship ||
  mongoose.model("Friendship", friendshipSchema);
