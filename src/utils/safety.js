import Setting from "../models/Setting.js";

// Add the words you want hidden to this list.
const BLOCKED_WORDS = ["fuck", "shit", "bitch", "asshole", "bastard", "damn"];
const pattern = new RegExp(`\\b(${BLOCKED_WORDS.join("|")})\\b`, "gi");

export async function cleanText(text) {
  const settings = await Setting.findOne({ key: "platform" }).lean();
  if (settings?.profanityFilterEnabled === false) return text;
  return text.replace(pattern, (word) => "*".repeat(word.length));
}

export async function inMaintenance() {
  const settings = await Setting.findOne({ key: "platform" }).lean();
  return Boolean(settings?.maintenanceMode);
}
