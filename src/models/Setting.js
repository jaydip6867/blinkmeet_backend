
import mongoose from "mongoose";

const settingSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: "platform",
    },

    maxMessagesPerMinute: {
      type: Number,
      default: 25,
    },

    allowNewRegistrations: {
      type: Boolean,
      default: true,
    },

    maintenanceMode: {
      type: Boolean,
      default: false,
    },

    profanityFilterEnabled: {
      type: Boolean,
      default: true,
    },
  },
  {
    collection: "settings",
    versionKey: false,
  }
);

const Setting =
  mongoose.models.Setting ||
  mongoose.model("Setting", settingSchema);

export default Setting;
