
import mongoose from "mongoose";

const contactSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    subject: { type: String, default: "" },
    message: { type: String, default: "" },
    status: { type: String, default: "new" },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "contacts", strict: false, versionKey: false }
);

export default mongoose.models.Contact ||
  mongoose.model("Contact", contactSchema);
