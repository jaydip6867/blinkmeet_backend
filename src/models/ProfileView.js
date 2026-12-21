
import mongoose from "mongoose";

const profileViewSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    viewedUserId: { type: String, required: true, index: true },
    viewerId: { type: String, required: true, index: true },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "profileViews", strict: false, versionKey: false }
);

export default mongoose.models.ProfileView ||
  mongoose.model("ProfileView", profileViewSchema);
