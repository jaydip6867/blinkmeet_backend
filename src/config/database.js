
import mongoose from "mongoose";

export async function connectDB() {
  try {
    if (!process.env.MONGODB_URI) {
      throw new Error("MONGODB_URI is missing from environment variables.");
    }

    await mongoose.connect(process.env.MONGODB_URI, {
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
