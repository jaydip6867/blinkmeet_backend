
import mongoose from "mongoose";

function sanitizeMongoUri(rawUri) {
  let uri = String(rawUri || "").trim();

  if (uri.startsWith("MONGODB_URI=")) {
    uri = uri.slice("MONGODB_URI=".length).trim();
  }

  // Strip accidental surrounding quotes (e.g. pasted into Render env vars or double-quoted in .env)
  uri = uri.replace(/^['"]+|['"]+$/g, "").trim();

  return uri;
}

export async function connectDB() {
  try {
    const mongoUri = sanitizeMongoUri(process.env.MONGODB_URI);

    if (!mongoUri) {
      throw new Error("MONGODB_URI is missing from environment variables.");
    }

    if (
      !mongoUri.startsWith("mongodb://") &&
      !mongoUri.startsWith("mongodb+srv://")
    ) {
      throw new Error(
        'Invalid MONGODB_URI scheme: expected it to start with "mongodb://" or "mongodb+srv://" without surrounding quotes.'
      );
    }

    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 15000,
    });

    console.log("MongoDB connected successfully!");
    console.log(`Database: ${mongoose.connection.name}`);
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    if (error.name === "MongooseServerSelectionError") {
      console.error(
        "Atlas hint: In MongoDB Atlas -> Security -> Network Access, add Render's IP or 0.0.0.0/0 (Allow Access from Anywhere)."
      );
    }
    throw error;
  }
}
