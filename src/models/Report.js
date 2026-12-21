
import mongoose from "mongoose";

const reportSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    reporterId: { type: String, required: true, index: true },
    reportedUserId: { type: String, required: true, index: true },
    reason: { type: String, default: "" },
    details: { type: String, default: "" },
    status: { type: String, default: "pending" },
    actionTaken: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "reports", strict: false, versionKey: false }
);

export default mongoose.models.Report ||
  mongoose.model("Report", reportSchema);
