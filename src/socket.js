import crypto from "node:crypto";
import { verifyToken } from "./auth.js";
import User from "./models/User.js";
import Setting from "./models/Setting.js";
import Activity from "./models/Activity.js";
import { cleanText as filterText, inMaintenance } from "./utils/safety.js";

export const runtimeState = {
  onlineUsers: new Map(),
  waitingQueue: [],
  activeRooms: new Map(),
  userRoom: new Map(),
  rateBuckets: new Map(),
  disconnectTimers: new Map(),
  io: null,
};

const RECONNECT_GRACE_PERIOD = 5000;

const BOT_REPLIES = [
  "Hey there! Nice to meet you on BlinkMeet. What are you up to today?",
  "That's awesome! I'm BlinkBot — here so you can test real-time messaging, typing indicators, and emojis anytime.",
  "Feel free to open a second browser tab and log in as Maya or Alex to test live user-to-user random matching!",
  "Haha, good point! Real-time Socket.IO delivery is working smoothly.",
  "You can also test clicking 'Next' to re-queue or 'End Chat' to close this session.",
];

async function recordSocketActivity(socket, userId, details = {}) {
  try {
    const user = userId
      ? await User.findOne({ id: userId }).select("id name email role").lean()
      : null;

    await Activity.create({
      id: `activity-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      actorId: user?.id || userId || null,
      actorName: user?.name || details.actorName || "Unknown user",
      actorEmail: user?.email || details.actorEmail || null,
      actorRole: user?.role || details.actorRole || "user",
      action: details.action || "SOCKET_EVENT",
      category: details.category || "random_chat",
      description: details.description || "",
      targetUserId: details.targetUserId || null,
      targetUserName: details.targetUserName || null,
      metadata: details.metadata || {},
      ipAddress: socket?.handshake?.address || null,
      userAgent: socket?.handshake?.headers?.["user-agent"] || null,
      status: details.status || "success",
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Socket activity logging failed:", error.message);
  }
}

function isBlockedBetweenUsers(userA, userB) {
  if (!userA || !userB) return false;
  return (
    (userA.blockedUsers || []).includes(userB.id) ||
    (userB.blockedUsers || []).includes(userA.id)
  );
}

function removeFromQueue(userId) {
  runtimeState.waitingQueue = runtimeState.waitingQueue.filter(
    (entry) => entry.userId !== userId
  );
}

async function checkRateLimit(userId) {
  const now = Date.now();
  const settings = await Setting.findOne({ key: "platform" })
    .select("maxMessagesPerMinute")
    .lean();
  const limit = settings?.maxMessagesPerMinute || 25;

  const recent = (runtimeState.rateBuckets.get(userId) || []).filter(
    (timestamp) => now - timestamp < 60_000
  );

  if (recent.length >= limit) return false;

  recent.push(now);
  runtimeState.rateBuckets.set(userId, recent);

  return true;
}

/**
 * Ends an active chat room and informs the other participant.
 */
async function leaveActiveRoom(
  io,
  userId,
  reason = "partner_left",
  socket = null
) {
  const roomId = runtimeState.userRoom.get(userId);
  if (!roomId) return;

  const room = runtimeState.activeRooms.get(roomId);
  runtimeState.userRoom.delete(userId);

  if (!room) return;

  const partnerId = room.users.find((id) => id !== userId);
  const partner =
    partnerId && partnerId !== "blinkbot"
      ? await User.findOne({ id: partnerId }).select("id name").lean()
      : null;

  await recordSocketActivity(socket, userId, {
    action: "CHAT_SESSION_ENDED",
    category: "random_chat",
    description: "A random chat session ended.",
    targetUserId: partner?.id || null,
    targetUserName: partner?.name || null,
    metadata: {
      roomId,
      reason,
      isBotRoom: Boolean(room.isBotRoom),
    },
  });

  if (partnerId && partnerId !== "blinkbot") {
    runtimeState.userRoom.delete(partnerId);

    const partnerSockets = runtimeState.onlineUsers.get(partnerId);
    if (partnerSockets) {
      for (const sid of partnerSockets) {
        io?.to(sid).emit("chat:ended", {
          roomId,
          reason,
        });
      }
    }
  }

  runtimeState.activeRooms.delete(roomId);
}

/**
 * Immediately disconnects a user after account deletion or administrative action.
 */
export function disconnectUser(userId, reason = "account_deleted") {
  const io = runtimeState.io;

  const pendingTimer = runtimeState.disconnectTimers.get(userId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    runtimeState.disconnectTimers.delete(userId);
  }

  removeFromQueue(userId);
  void leaveActiveRoom(io, userId, reason);
  runtimeState.rateBuckets.delete(userId);

  const userSockets = runtimeState.onlineUsers.get(userId);
  if (userSockets) {
    for (const socketId of userSockets) {
      const socket = io?.sockets?.sockets?.get(socketId);
      if (socket) {
        socket.emit("account:deleted", {
          message: "Your account is no longer available.",
        });
      }
    }
  }

  runtimeState.onlineUsers.delete(userId);

  if (io) {
    io.emit("presence:changed", {
      userId,
      online: false,
    });

    io.emit("presence:count", {
      onlineCount: runtimeState.onlineUsers.size,
    });

    if (userSockets) {
      for (const socketId of userSockets) {
        const socket = io.sockets.sockets.get(socketId);
        if (socket) {
          socket.disconnect(true);
        }
      }
    }
  }

  return true;
}

/**
 * Matches active users from the waiting queue.
 */
async function tryMatchUsers(io) {
  if (runtimeState.waitingQueue.length < 2) return;

  const queuedIds = [
    ...new Set(runtimeState.waitingQueue.map((entry) => entry.userId)),
  ];
  const activeUsers = await User.find({
    id: { $in: queuedIds },
    status: "active",
    role: { $ne: "admin" },
  })
    .select("id name avatarColor avatar avatarUrl blockedUsers")
    .lean();

  const userMap = new Map(activeUsers.map((u) => [u.id, u]));

  while (runtimeState.waitingQueue.length >= 2) {
    const first = runtimeState.waitingQueue[0];
    const firstUser = userMap.get(first.userId);

    if (!firstUser) {
      removeFromQueue(first.userId);
      continue;
    }

    let matchIdx = -1;

    for (let i = 1; i < runtimeState.waitingQueue.length; i++) {
      const candidate = runtimeState.waitingQueue[i];
      if (candidate.userId === first.userId) continue;

      const candidateUser = userMap.get(candidate.userId);
      if (!candidateUser) {
        removeFromQueue(candidate.userId);
        i--;
        continue;
      }

      if (isBlockedBetweenUsers(firstUser, candidateUser)) continue;

      const prefMatch =
        first.preference === "Any" ||
        candidate.preference === "Any" ||
        first.preference === candidate.preference;

      if (prefMatch) {
        matchIdx = i;
        break;
      }
    }

    if (matchIdx === -1) break;

    const second = runtimeState.waitingQueue[matchIdx];
    const secondUser = userMap.get(second.userId);

    removeFromQueue(first.userId);
    removeFromQueue(second.userId);

    if (!secondUser) continue;

    const roomId = `room-${crypto.randomUUID().slice(0, 8)}`;

    const room = {
      id: roomId,
      users: [firstUser.id, secondUser.id],
      isBotRoom: false,
      createdAt: new Date().toISOString(),
      messages: [],
    };

    runtimeState.activeRooms.set(roomId, room);
    runtimeState.userRoom.set(firstUser.id, roomId);
    runtimeState.userRoom.set(secondUser.id, roomId);

    await Promise.all([
      recordSocketActivity(null, firstUser.id, {
        action: "RANDOM_CHAT_MATCHED",
        category: "random_chat",
        description: `Matched with ${secondUser.name} in Random Chat.`,
        targetUserId: secondUser.id,
        targetUserName: secondUser.name,
        metadata: { roomId, preference: first.preference },
      }),
      recordSocketActivity(null, secondUser.id, {
        action: "RANDOM_CHAT_MATCHED",
        category: "random_chat",
        description: `Matched with ${firstUser.name} in Random Chat.`,
        targetUserId: firstUser.id,
        targetUserName: firstUser.name,
        metadata: { roomId, preference: second.preference },
      }),
    ]);

    io.to(first.socketId).emit("match:found", {
      roomId,
      partner: {
        id: secondUser.id,
        name: secondUser.name,
        avatarColor: secondUser.avatarColor,
        avatar: secondUser.avatar || null,
        avatarUrl: secondUser.avatarUrl || null,
        topic: second.preference,
        online: true,
      },
    });

    io.to(second.socketId).emit("match:found", {
      roomId,
      partner: {
        id: firstUser.id,
        name: firstUser.name,
        avatarColor: firstUser.avatarColor,
        avatar: firstUser.avatar || null,
        avatarUrl: firstUser.avatarUrl || null,
        topic: first.preference,
        online: true,
      },
    });
  }
}

export function initSocket(io) {
  runtimeState.io = io;

  // ==================== Socket Authentication ====================

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;

    if (!token) {
      return next(new Error("Authentication required"));
    }

    try {
      const payload = verifyToken(token);
      const user = await User.findOne({ id: payload.sub }).lean();

      if (!user || user.status !== "active") {
        return next(new Error("Account unavailable"));
      }

      socket.userId = user.id;
      socket.userRole = user.role;

      return next();
    } catch {
      await recordSocketActivity(socket, null, {
        actorName: "Unknown visitor",
        actorRole: "guest",
        action: "SOCKET_AUTH_FAILED",
        category: "security",
        description:
          "A Socket.IO connection was rejected due to an invalid token.",
        status: "failed",
      });

      return next(new Error("Invalid token"));
    }
  });

  // ==================== Socket Connection ====================

  io.on("connection", (socket) => {
    const userId = socket.userId;

    // Block new chats and messages during maintenance.
    socket.use(async ([event], next) => {
      const blocked = ["queue:join", "queue:bot", "chat:next", "chat:message"];
      if (blocked.includes(event) && (await inMaintenance())) {
        socket.emit("chat:error", {
          message: "BlinkMeet is under maintenance. Please try again later.",
        });
        return;
      }
      next();
    });

    const pendingDisconnect = runtimeState.disconnectTimers.get(userId);
    if (pendingDisconnect) {
      clearTimeout(pendingDisconnect);
      runtimeState.disconnectTimers.delete(userId);
    }

    const isFirstConnection = !runtimeState.onlineUsers.has(userId);

    if (!runtimeState.onlineUsers.has(userId)) {
      runtimeState.onlineUsers.set(userId, new Set());
    }

    runtimeState.onlineUsers.get(userId).add(socket.id);

    runtimeState.waitingQueue = runtimeState.waitingQueue.map((entry) =>
      entry.userId === userId ? { ...entry, socketId: socket.id } : entry
    );

    if (isFirstConnection) {
      void recordSocketActivity(socket, userId, {
        action: "USER_ONLINE",
        category: "presence",
        description: "User came online.",
      });

      void User.findOne({ id: userId })
        .lean()
        .then((found) => {
          io.emit("presence:changed", {
            userId,
            online: found?.preferences?.showOnlineStatus !== false,
          });
        });
    }

    io.emit("presence:count", {
      onlineCount: runtimeState.onlineUsers.size,
    });

    // ==================== Random Chat Queue ====================

    socket.on("queue:join", async ({ preference = "Any" } = {}) => {
      try {
        const currentUser = await User.findOne({
          id: userId,
          status: "active",
        }).lean();

        if (!currentUser) {
          socket.emit("chat:error", {
            message: "Your account is no longer available.",
          });
          socket.disconnect(true);
          return;
        }

        if (currentUser.role === "admin") {
          socket.emit("chat:error", {
            message: "Admin accounts cannot join user chat queues.",
          });
          return;
        }

        await leaveActiveRoom(io, userId, "partner_next", socket);

        const alreadyWaiting = runtimeState.waitingQueue.some(
          (entry) => entry.userId === userId
        );

        removeFromQueue(userId);

        runtimeState.waitingQueue.push({
          userId,
          socketId: socket.id,
          preference,
          joinedAt: Date.now(),
        });

        if (!alreadyWaiting) {
          await recordSocketActivity(socket, userId, {
            action: "RANDOM_CHAT_QUEUE_JOINED",
            category: "random_chat",
            description: "User joined the Random Chat waiting queue.",
            metadata: { preference },
          });
        }

        socket.emit("queue:waiting", {
          position: runtimeState.waitingQueue.length,
        });

        await tryMatchUsers(io);
      } catch (err) {
        console.error("queue:join error:", err.message);
        socket.emit("chat:error", {
          message: "Unable to join matching queue right now.",
        });
      }
    });

    socket.on("queue:leave", async () => {
      const wasWaiting = runtimeState.waitingQueue.some(
        (entry) => entry.userId === userId
      );

      removeFromQueue(userId);

      if (wasWaiting) {
        await recordSocketActivity(socket, userId, {
          action: "RANDOM_CHAT_QUEUE_LEFT",
          category: "random_chat",
          description: "User left the Random Chat waiting queue.",
        });
      }

      socket.emit("queue:left");
    });

    // ==================== BlinkBot Chat ====================

    socket.on("queue:bot", async () => {
      try {
        const currentUser = await User.findOne({
          id: userId,
          status: "active",
        }).lean();

        if (!currentUser) {
          socket.disconnect(true);
          return;
        }

        if (currentUser.role === "admin") {
          socket.emit("chat:error", {
            message: "Admin accounts cannot use the user chat room.",
          });
          return;
        }

        await leaveActiveRoom(io, userId, "partner_next", socket);
        removeFromQueue(userId);

        const roomId = `bot-${crypto.randomUUID().slice(0, 8)}`;

        runtimeState.activeRooms.set(roomId, {
          id: roomId,
          users: [userId, "blinkbot"],
          isBotRoom: true,
          createdAt: new Date().toISOString(),
          messages: [],
        });

        runtimeState.userRoom.set(userId, roomId);

        await recordSocketActivity(socket, userId, {
          action: "BOT_CHAT_STARTED",
          category: "random_chat",
          description: "User started a BlinkBot practice session.",
          metadata: {
            roomId,
            partner: "BlinkBot",
          },
        });

        socket.emit("match:found", {
          roomId,
          partner: {
            id: "blinkbot",
            name: "BlinkBot (Solo Demo)",
            avatarColor: "#0d9488",
            topic: "Demo Practice",
            online: true,
            isBot: true,
          },
        });
      } catch (err) {
        console.error("queue:bot error:", err.message);
        socket.emit("chat:error", {
          message: "Unable to start practice chat right now.",
        });
      }
    });

    // ==================== Chat Messages ====================

    socket.on("chat:message", async ({ roomId, text } = {}) => {
      try {
        const currentUser = await User.findOne({
          id: userId,
          status: "active",
        }).lean();

        if (!currentUser) {
          socket.emit("account:deleted", {
            message: "Your account is no longer available.",
          });
          socket.disconnect(true);
          return;
        }

        const cleanText = String(text || "").trim().slice(0, 1000);
        if (!cleanText) return;

        const activeRoomId = runtimeState.userRoom.get(userId);
        if (!activeRoomId || activeRoomId !== roomId) {
          socket.emit("chat:error", {
            message: "This chat session is no longer active.",
          });
          return;
        }

        if (!(await checkRateLimit(userId))) {
          await recordSocketActivity(socket, userId, {
            action: "CHAT_MESSAGE_RATE_LIMITED",
            category: "security",
            description:
              "A chat message was rejected because the user exceeded the message rate limit.",
            status: "blocked",
          });

          socket.emit("chat:error", {
            message:
              "You are sending messages too quickly. Please wait a moment.",
          });
          return;
        }

        const room = runtimeState.activeRooms.get(roomId);
        if (!room) return;

        const msg = {
          id: crypto.randomUUID(),
          roomId,
          senderId: userId,
          text: await filterText(cleanText),
          timestamp: new Date().toISOString(),
        };

        room.messages.push(msg);

        await recordSocketActivity(socket, userId, {
          action: "CHAT_MESSAGE_SENT",
          category: "messaging",
          description: "User sent a Random Chat message.",
          metadata: {
            roomId,
            isBotRoom: Boolean(room.isBotRoom),
          },
        });

        for (const participantId of room.users) {
          if (participantId === "blinkbot") continue;

          const sockets = runtimeState.onlineUsers.get(participantId);
          if (sockets) {
            for (const sid of sockets) {
              io.to(sid).emit("chat:message", msg);
            }
          }
        }

        if (room.isBotRoom) {
          socket.emit("chat:typing", {
            roomId,
            isTyping: true,
          });

          setTimeout(() => {
            if (!runtimeState.activeRooms.has(roomId)) return;

            socket.emit("chat:typing", {
              roomId,
              isTyping: false,
            });

            const reply = {
              id: crypto.randomUUID(),
              roomId,
              senderId: "blinkbot",
              text: BOT_REPLIES[
                Math.floor(Math.random() * BOT_REPLIES.length)
              ],
              timestamp: new Date().toISOString(),
            };

            room.messages.push(reply);
            socket.emit("chat:message", reply);
          }, 850);
        }
      } catch (err) {
        console.error("chat:message error:", err.message);
      }
    });

    // ==================== Typing Indicator ====================

    socket.on("chat:typing", ({ roomId, isTyping } = {}) => {
      const activeRoomId = runtimeState.userRoom.get(userId);
      if (!activeRoomId || activeRoomId !== roomId) return;

      const room = runtimeState.activeRooms.get(roomId);
      if (!room) return;

      const partnerId = room.users.find((id) => id !== userId);
      if (!partnerId || partnerId === "blinkbot") return;

      const partnerSockets = runtimeState.onlineUsers.get(partnerId);
      if (partnerSockets) {
        for (const sid of partnerSockets) {
          io.to(sid).emit("chat:typing", {
            roomId,
            isTyping: Boolean(isTyping),
          });
        }
      }
    });

    // ==================== End Chat ====================

    socket.on("chat:end", async () => {
      await leaveActiveRoom(io, userId, "ended_by_partner", socket);
      socket.emit("chat:ended", {
        reason: "ended_by_you",
      });
    });

    // ==================== Next Chat ====================

    socket.on("chat:next", async ({ preference = "Any" } = {}) => {
      try {
        const currentUser = await User.findOne({
          id: userId,
          status: "active",
        }).lean();

        if (!currentUser) {
          socket.disconnect(true);
          return;
        }

        await leaveActiveRoom(io, userId, "partner_next", socket);

        const alreadyWaiting = runtimeState.waitingQueue.some(
          (entry) => entry.userId === userId
        );

        removeFromQueue(userId);

        runtimeState.waitingQueue.push({
          userId,
          socketId: socket.id,
          preference,
          joinedAt: Date.now(),
        });

        if (!alreadyWaiting) {
          await recordSocketActivity(socket, userId, {
            action: "RANDOM_CHAT_NEXT",
            category: "random_chat",
            description: "User requested another Random Chat partner.",
            metadata: { preference },
          });
        }

        socket.emit("queue:waiting", {
          position: runtimeState.waitingQueue.length,
        });

        await tryMatchUsers(io);
      } catch (err) {
        console.error("chat:next error:", err.message);
      }
    });

    // ==================== Disconnect ====================

    socket.on("disconnect", () => {
      const set = runtimeState.onlineUsers.get(userId);

      if (set) {
        set.delete(socket.id);

        if (set.size === 0) {
          const disconnectTimer = setTimeout(() => {
            if (
              runtimeState.disconnectTimers.get(userId) !== disconnectTimer
            ) {
              return;
            }

            runtimeState.disconnectTimers.delete(userId);

            const currentSockets = runtimeState.onlineUsers.get(userId);
            if (currentSockets && currentSockets.size > 0) {
              return;
            }

            runtimeState.onlineUsers.delete(userId);

            io.emit("presence:changed", {
              userId,
              online: false,
            });

            void recordSocketActivity(socket, userId, {
              action: "USER_OFFLINE",
              category: "presence",
              description: "User went offline.",
            });

            removeFromQueue(userId);

            void leaveActiveRoom(
              io,
              userId,
              "partner_disconnected",
              socket
            );

            io.emit("presence:count", {
              onlineCount: runtimeState.onlineUsers.size,
            });
          }, RECONNECT_GRACE_PERIOD);

          runtimeState.disconnectTimers.set(userId, disconnectTimer);
        }
      }

      io.emit("presence:count", {
        onlineCount: runtimeState.onlineUsers.size,
      });
    });
  });
}
