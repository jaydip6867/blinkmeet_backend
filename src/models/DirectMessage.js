
import mongoose from "mongoose";

const directMessageSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    senderId: { type: String, required: true, index: true },
    recipientId: { type: String, required: true, index: true },
    text: { type: String, required: true, default: "" },
    read: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "directMessages", strict: false, versionKey: false }
);

export default mongoose.models.DirectMessage ||
  mongoose.model("DirectMessage", directMessageSchema);
