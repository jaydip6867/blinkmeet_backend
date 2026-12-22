
import "dotenv/config";

import http from "http";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";

import { createRouter } from "./routes.js";
import { initSocket } from "./socket.js";
import { connectDB } from "./config/database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4000;

const app = express();
app.set("trust proxy", 1);

// Profile image upload directory
const UPLOADS_DIR = path.join(__dirname, "..", "uploads");

fs.mkdirSync(path.join(UPLOADS_DIR, "profiles"), {
  recursive: true,
});

// Serve uploaded images
app.use("/uploads", express.static(UPLOADS_DIR));

app.use(cors());
app.use(express.json());
app.use("/api", createRouter());

const clientDist = path.join(__dirname, "..", "..", "client", "dist");

if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));

  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api") || req.path.startsWith("/uploads")) {
      return next();
    }

    res.sendFile(path.join(clientDist, "index.html"));
  });
}

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});

initSocket(io);

async function startServer() {
  try {
    await connectDB();

    server.listen(PORT, () => {
      console.log(`BlinkMeet server listening on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start BlinkMeet:", error);
    process.exit(1);
  }
}

startServer();
