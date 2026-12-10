// @ts-nocheck
import dotenv from "dotenv";
dotenv.config();
import logger from "./utils/safeLogger";
import { captureException, initMonitoring } from "./utils/monitoring";

const weakJwtSecrets = new Set([
  "your-placeholder-secret-key",
  "your-super-secret-jwt-key-change-this-in-production",
  "dev-jwt-secret-not-for-production",
]);

import { isProduction, validateEnv } from "./config/env";
import { disconnectPrisma } from "./config/prisma";
import { errorHandler } from "./middleware/errorHandler";

function fatalConfigError(message) {
  logger.error(`FATAL CONFIG ERROR: ${message}`);
  process.exit(1);
}

initMonitoring();
try { validateEnv(); } catch (error) { fatalConfigError(error?.message || "Invalid environment configuration"); }

const accessSecret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;

if (!accessSecret || !refreshSecret) {
  fatalConfigError("JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are required. JWT_SECRET is accepted only for local backward compatibility.");
}

if (accessSecret.length < 32 || refreshSecret.length < 32) {
  fatalConfigError("JWT_SECRET must be at least 32 characters long.");
}

if (weakJwtSecrets.has(accessSecret) || weakJwtSecrets.has(refreshSecret)) {
  fatalConfigError("JWT secrets are using known weak/default values.");
}

if (isProduction && accessSecret === refreshSecret) {
  fatalConfigError("JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different in production.");
}

if (isProduction && !process.env.DATABASE_URL) {
  fatalConfigError("DATABASE_URL is required in production.");
}

if (isProduction && !(process.env.FRONTEND_URL || process.env.CLIENT_URL || process.env.CORS_ALLOWED_ORIGINS || process.env.FRONTEND_ORIGINS)) {
  fatalConfigError("FRONTEND_URL, CLIENT_URL, CORS_ALLOWED_ORIGINS, or FRONTEND_ORIGINS is required in production.");
}

import express from "express";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import cors from "cors";
import morgan from "morgan";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import hpp from "hpp";
import jwt from "jsonwebtoken";
import { checkDatabase } from "./lib/prisma";
import { getJwtSecret, requiresEmailVerification } from "./utils/security";
import { isValidMove as validateMove, applyMove, opponent, } from "./chessUtils";
import { createInitialGameState, isPlayableStatus } from "./gameState";
import authRoutes from "./routes/auth";
import gameRoutes from "./routes/games";
import billingRoutes from "./routes/billing";
import socialRoutes from "./routes/social";
import automationRoutes from "./routes/automation";
import adminRoutes from "./routes/admin";
import puzzleRoutes from "./routes/puzzles";
import feedbackRoutes from "./routes/feedback";
import paymentRoutes from "./routes/payments";
import waitlistRoutes from "./routes/waitlist";
import analysisRoutes from "./routes/analysis";
import referralRoutes from "./routes/referrals";
import tournamentRoutes from "./routes/tournaments";
import meRoutes from "./routes/me";
import coachRoutes from "./routes/coach";
import openingRoutes from "./routes/openings";
import mistakeRoutes from "./routes/mistakes";
import blogRoutes from "./routes/blog";
import shareRoutes from "./routes/share";
import supportRoutes from "./routes/support";
import messageRoutes from "./routes/messages";
import settingsRoutes from "./routes/settings";
import profileRoutes from "./routes/profile";
import User from "./models/User";
import { createLiveRoom, loadLiveRooms, saveOnlineGame, seatPlayer, updateLiveRoom } from "./repositories/gameHistoryRepository";
import { clockDeadline, createMatchClock, startMatchClock, updateMatchClock } from "./liveMatchClock";
import { snapshotRoom } from "./repositories/liveMatchState";
import { setActiveSocketState } from "./activeRooms";
import Conversation from "./models/Conversation";


function sanitizeRequestObject(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    value.forEach(sanitizeRequestObject);
    return value;
  }
  for (const key of Object.keys(value)) {
    if (key.startsWith("$") || key.includes(".")) {
      delete value[key];
      continue;
    }
    sanitizeRequestObject(value[key]);
  }
  return value;
}

function requestKeySanitizer(req, _res, next) {
  sanitizeRequestObject(req.body);
  sanitizeRequestObject(req.params);
  sanitizeRequestObject(req.query);
  next();
}

const app = express();
const server = http.createServer(app);
app.set("trust proxy", 1);

function parseCsvEnv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCookies(cookieHeader = "") {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((cookies, part) => {
      const separatorIndex = part.indexOf("=");
      if (separatorIndex === -1) return cookies;
      const key = decodeURIComponent(part.slice(0, separatorIndex).trim());
      const value = decodeURIComponent(part.slice(separatorIndex + 1).trim());
      cookies[key] = value;
      return cookies;
    }, {});
}

// Configure CORS for the frontend
const configuredOrigins = Array.from(new Set([
  ...parseCsvEnv(process.env.CORS_ALLOWED_ORIGINS),
  ...parseCsvEnv(process.env.FRONTEND_ORIGINS),
  ...parseCsvEnv(process.env.CLIENT_URL),
  ...parseCsvEnv(process.env.FRONTEND_URL),
  "https://getchessplay.com",
  "https://www.getchessplay.com",
  "https://getchessplay.vercel.app",
].filter(Boolean)));

if (isProduction && configuredOrigins.length === 0) {
  fatalConfigError("FRONTEND_ORIGINS or FRONTEND_URL must be configured in production.");
}

const developmentOrigins = isProduction
  ? []
  : [
      "http://localhost:5173",
      "http://localhost:5174",
      "http://127.0.0.1:5173",
      "http://127.0.0.1:5174",
      /^http:\/\/192\.168\.\d+\.\d+:5173$/,
      /^http:\/\/192\.168\.\d+\.\d+:5174$/,
      /^http:\/\/10\.\d+\.\d+\.\d+:5173$/,
      /^http:\/\/10\.\d+\.\d+\.\d+:5174$/,
      /^http:\/\/172\.\d+\.\d+\.\d+:5173$/,
      /^http:\/\/172\.\d+\.\d+\.\d+:5174$/,
    ];

const allowedOrigins = [...configuredOrigins, ...developmentOrigins];

function isAllowedOrigin(origin) {
  return allowedOrigins.some((pattern) => {
    if (typeof pattern === "string") return pattern === origin;
    return pattern.test(origin);
  });
}

function corsOriginForRequest(req, origin, callback) {
  if (!origin) {
    return callback(null, !isProduction || req.path === "/health" || req.path === "/healthz");
  }

  if (isAllowedOrigin(origin)) {
    return callback(null, true);
  }

  logger.warn("Blocked by CORS", { origin });
  return callback(null, false);
}

function createCorsOptions(req) {
  return {
    origin(origin, callback) {
      corsOriginForRequest(req, origin, callback);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  };
}

function enforceProductionOrigin(req, res, next) {
  if (!isProduction) return next();

  const origin = req.headers.origin;
  if (!origin) {
    if (req.path === "/health" || req.path === "/healthz") return next();
    if (req.method === "POST" && req.path === "/api/payments/webhook") return next();
    return res.status(403).json({ message: "Origin is required" });
  }

  if (!isAllowedOrigin(origin)) {
    return res.status(403).json({ message: "Origin is not allowed" });
  }

  next();
}

const socketCorsOptions = {
  origin(origin, callback) {
    if (!origin) {
      return callback(null, !isProduction);
    }
    return callback(null, isAllowedOrigin(origin));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  credentials: true,
};

const cspOrigins = allowedOrigins.filter((origin) => typeof origin === "string");
const cspConnectSources = [
  "'self'",
  ...cspOrigins,
  ...cspOrigins.map((origin) =>
    origin.replace(/^http:/, "ws:").replace(/^https:/, "wss:"),
  ),
];

const io = new SocketIOServer(server, {
  cors: socketCorsOptions,
  maxHttpBufferSize: 20_000,
  transports: ["websocket", "polling"],
  pingInterval: 25_000,
  pingTimeout: 20_000,
  allowEIO3: false,
});

const RECONNECTION_GRACE_MS = 60 * 1000;
const CHAT_MAX_LENGTH = 200;
const CHAT_RATE_LIMIT_COUNT = 5;
const CHAT_RATE_LIMIT_WINDOW_MS = 5000;
const BLOCKED_WORDS = String(process.env.BLOCKED_WORDS || "")
  .split(",")
  .map((word) => word.trim().toLowerCase())
  .filter(Boolean);

// Socket authentication middleware
io.use(async (socket, next) => {
  try {
    const cookies = parseCookies(socket.handshake.headers.cookie || "");
    const token = socket.handshake.auth?.accessToken || cookies.accessToken || cookies.authToken;
    if (!token) {
      return next(new Error("Authentication required"));
    }

    const decoded = jwt.verify(token, getJwtSecret("access"));
    if (decoded.type && decoded.type !== "access") {
      return next(new Error("Invalid token type"));
    }
    const user = await User.findById(decoded.userId);
    if (!user || user.deletedAt || user.isBanned || decoded.tokenVersion !== (user.tokenVersion || 0)) {
      return next(new Error("Invalid session"));
    }
    if (requiresEmailVerification(user)) return next(new Error("Email verification required"));

    socket.user = user;
    next();
  } catch (error) {
    const message = error?.name === "TokenExpiredError" ? "Invalid token: expired" : "Invalid token";
    next(new Error(message));
  }
});

// Game rooms storage
const rooms = new Map();
setActiveSocketState({ rooms });
const roomWrites = new Map();
const clockTimers = new Map();
let shuttingDown = false;

function queueRoomWrite(roomId, action) {
  if (!roomId) return action();
  const previous = roomWrites.get(roomId) || Promise.resolve();
  const pending = previous.catch(() => {}).then(action);
  roomWrites.set(roomId, pending);
  return pending.finally(() => {
    if (roomWrites.get(roomId) === pending) roomWrites.delete(roomId);
  });
}
const players = new Map(); // socket.id -> { roomId, color, playerName }
const spectators = new Map(); // roomId -> Set<socket.id>
const spectatorRooms = new Map(); // socket.id -> roomId
const reconnectionTimers = new Map(); // `${roomId}:${color}` -> Timeout
const matchmakingQueue = []; // { socketId, userId, playerName, ratingRange, rating }
const chatRateLimits = new Map(); // socket.id -> { count, resetAt }

const SOCKET_EVENT_LIMITS = {
  makeMove: { count: 12, windowMs: 5000 },
  joinRoom: { count: 8, windowMs: 60_000 },
  createRoom: { count: 6, windowMs: 60_000 },
  joinQueue: { count: 12, windowMs: 60_000 },
  sendMessage: { count: 5, windowMs: 5000 },
  default: { count: 40, windowMs: 10_000 },
};
const socketEventRateLimits = new Map();

function exceedsSocketEventRateLimit(socketId, eventName) {
  const now = Date.now();
  const rule = SOCKET_EVENT_LIMITS[eventName] || SOCKET_EVENT_LIMITS.default;
  const key = `${socketId}:${eventName}`;
  const current = socketEventRateLimits.get(key);
  const bucket = current && current.resetAt > now ? current : { count: 0, resetAt: now + rule.windowMs };
  bucket.count += 1;
  socketEventRateLimits.set(key, bucket);
  return bucket.count > rule.count;
}

function isSafeSocketPayload(args) {
  try {
    return Buffer.byteLength(JSON.stringify(args), "utf8") <= 20_000;
  } catch {
    return false;
  }
}

app.use((req, res, next) => cors(createCorsOptions(req))(req, res, next));
app.use(enforceProductionOrigin);
app.use(cookieParser());
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProduction ? 300 : 2000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please slow down." },
}));
app.use(
  helmet({
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: [...cspConnectSources, "https://accounts.google.com", "https://oauth2.googleapis.com"],
        scriptSrc: ["'self'", "'wasm-unsafe-eval'", "https://accounts.google.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com"],
        imgSrc: ["'self'", "data:", "https:", "blob:"],
        fontSrc: ["'self'", "data:"],
        workerSrc: ["'self'", "blob:"],
      },
    },
  }),
);
app.use(express.json({
  limit: "20kb",
  verify: (req, _res, buffer) => {
    if (req.method === "POST" && req.path === "/api/payments/webhook") req.rawBody = Buffer.from(buffer);
  },
}));
app.use(requestKeySanitizer);
app.use(hpp());
if (process.env.NODE_ENV === "production") {
  app.use(morgan("combined"));
}

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/games", gameRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/social", socialRoutes);
app.use("/api/automation", automationRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/puzzles", puzzleRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/waitlist", waitlistRoutes);
app.use("/api/analysis", analysisRoutes);
app.use("/api/referrals", referralRoutes);
app.use("/api/tournaments", tournamentRoutes);
app.use("/api/me", meRoutes);
app.use("/api/coach", coachRoutes);
app.use("/api/openings", openingRoutes);
app.use("/api/mistakes", mistakeRoutes);
app.use("/api/blog", blogRoutes);
app.use("/api/share", shareRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/profile", profileRoutes);

// Basic health check
app.get("/health", (req, res) => {
  const secret = req.headers["x-health-secret"];
  if (process.env.HEALTH_SECRET && secret !== process.env.HEALTH_SECRET) {
    return res.status(401).json({ status: "unauthorized" });
  }

  res.json({
    status: "ok",
    rooms: rooms.size,
    players: players.size,
  });
});

// Public platform health check for hosts that cannot attach secret headers.
app.get("/healthz", (req, res) => {
  res.json({
    status: "ok",
    service: "chessplay-backend",
  });
});

function isValidMove(gameState, fromRow, fromCol, toRow, toCol) {
  return validateMove(gameState, fromRow, fromCol, toRow, toCol);
}

function getReconnectKey(roomId, color) {
  return `${roomId}:${color}`;
}

function clearReconnectTimer(roomId, color) {
  const key = getReconnectKey(roomId, color);
  const timer = reconnectionTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    reconnectionTimers.delete(key);
  }
}

function removeFromQueue(socketId) {
  const index = matchmakingQueue.findIndex((entry) => entry.socketId === socketId);
  if (index !== -1) {
    matchmakingQueue.splice(index, 1);
    broadcastQueueUpdate();
  }
}

function broadcastQueueUpdate() {
  const size = matchmakingQueue.length;
  for (const entry of matchmakingQueue) {
    const socket = io.sockets.sockets.get(entry.socketId);
    socket?.emit("queueUpdate", { queueSize: size });
  }
}

function getRatingRange(rating) {
  return {
    min: rating - 200,
    max: rating + 200,
  };
}

function findQueuedOpponent(entry) {
  return matchmakingQueue.find((candidate) => {
    if (candidate.socketId === entry.socketId || candidate.userId === entry.userId) return false;
    const sameMode = !entry.mode || !candidate.mode || entry.mode === "casual" || candidate.mode === "casual" || entry.mode === candidate.mode;
    const sameTime = typeof entry.timeControlIndex !== "number" || typeof candidate.timeControlIndex !== "number" || entry.timeControlIndex === candidate.timeControlIndex;
    const ratingWindow = entry.mode === "advanced" || candidate.mode === "advanced" ? 350 : entry.mode === "beginner" || candidate.mode === "beginner" ? 300 : 200;
    return sameMode && sameTime && Math.abs(candidate.rating - entry.rating) <= ratingWindow;
  });
}

function stripHtmlTags(text) {
  return text.replace(/<[^>]*>/g, "");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRoomCode(value) {
  const roomId = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(roomId) ? roomId : "";
}

function safePlayerName(value, fallback = "Player") {
  const name = stripHtmlTags(String(value || fallback)).replace(/[^\w .-]/g, "").trim().slice(0, 30);
  return name || fallback;
}

function censorBlockedWords(text) {
  if (BLOCKED_WORDS.length === 0) return text;

  let sanitized = text;
  for (const blockedWord of BLOCKED_WORDS) {
    const pattern = new RegExp(`\\b${escapeRegex(blockedWord)}\\b`, "gi");
    sanitized = sanitized.replace(pattern, (match) => "*".repeat(match.length));
  }
  return sanitized;
}

function exceedsChatRateLimit(socketId) {
  const now = Date.now();
  const tracker = chatRateLimits.get(socketId);

  if (!tracker || now >= tracker.resetAt) {
    chatRateLimits.set(socketId, {
      count: 1,
      resetAt: now + CHAT_RATE_LIMIT_WINDOW_MS,
    });
    return false;
  }

  if (tracker.count >= CHAT_RATE_LIMIT_COUNT) {
    return true;
  }

  tracker.count += 1;
  return false;
}

function getSpectatorCount(roomId) {
  return spectators.get(roomId)?.size || 0;
}

function emitSpectatorCount(roomId) {
  io.to(roomId).emit("spectatorCount", {
    roomId,
    count: getSpectatorCount(roomId),
  });
}

function cleanupSpectator(socketId, leaveSocketRoom = false) {
  const roomId = spectatorRooms.get(socketId);
  if (!roomId) return;

  const roomSpectators = spectators.get(roomId);
  if (roomSpectators) {
    roomSpectators.delete(socketId);
    if (roomSpectators.size === 0) {
      spectators.delete(roomId);
    }
  }

  if (leaveSocketRoom) {
    const socketInstance = io.sockets.sockets.get(socketId);
    if (socketInstance) {
      socketInstance.leave(roomId);
    }
  }

  spectatorRooms.delete(socketId);
  emitSpectatorCount(roomId);
}

function restoreRoom(record) {
  const { live, roomId, result } = record.data;
  if (!live?.clock || !live.players || result === "cancelled") return null;
  const state = { ...live, gameId: record.id, chatHistory: [] };
  for (const slot of Object.values(state.players)) {
    slot.id = null;
    slot.disconnected = Boolean(slot.userId);
  }
  rooms.set(roomId, state);
  scheduleClock(roomId);
  return state;
}

function scheduleClock(roomId, minimumDelay = 0) {
  clearTimeout(clockTimers.get(roomId));
  clockTimers.delete(roomId);
  const room = rooms.get(roomId);
  if (!room || !isPlayableStatus(room.status) || shuttingDown) return;
  const deadline = clockDeadline(room.clock);
  if (deadline === null) return;
  clockTimers.set(roomId, setTimeout(() => {
    queueRoomWrite(roomId, async () => {
      if (deadline > Date.now()) scheduleClock(roomId);
      else await expireClock(roomId);
    }).catch((error) => {
      logger.error("Could not record match timeout", error);
      scheduleClock(roomId, 1000);
    });
  }, Math.max(minimumDelay, deadline - Date.now())));
}

async function finishRoom(roomId, status, winnerColor, now = Date.now()) {
  const room = rooms.get(roomId);
  if (!room || !isPlayableStatus(room.status)) return false;
  const result = winnerColor === "w" ? "white" : winnerColor === "b" ? "black" : "draw";
  const next = { ...room, status, winnerColor, clock: updateMatchClock(room.clock, now, null) };
  if (!await saveOnlineGame(room.gameId, undefined, { result, status }, snapshotRoom(next))) return false;
  Object.assign(room, next, { clockServerNow: Date.now() });
  scheduleClock(roomId);
  clearReconnectTimer(roomId, "w");
  clearReconnectTimer(roomId, "b");
  return true;
}

async function expireClock(roomId, now = Date.now()) {
  const room = rooms.get(roomId);
  if (!room || !isPlayableStatus(room.status)) return false;
  const deadline = clockDeadline(room.clock);
  if (deadline === null || deadline > now) return false;
  const winnerColor = opponent(room.clock.activeColor);
  if (!await finishRoom(roomId, "timeout", winnerColor, now)) return false;
  io.to(roomId).emit("gameTimedOut", { winnerColor, gameState: room });
  return true;
}

function scheduleReconnect(roomId, color, minimumDelay = 0) {
  clearReconnectTimer(roomId, color);
  const room = rooms.get(roomId);
  if (!room || !isPlayableStatus(room.status) || shuttingDown) return;
  const slot = room.players[color];
  if (!slot.disconnected || !slot.reconnectBy || !room.players[opponent(color)].id) return;

  const key = getReconnectKey(roomId, color);
  const timer = setTimeout(() => {
    reconnectionTimers.delete(key);
    queueRoomWrite(roomId, async () => {
      if (slot.reconnectBy > Date.now()) scheduleReconnect(roomId, color);
      else await awardAbandonmentWin(roomId, color);
    }).catch((error) => {
      logger.error("Could not record match abandonment", error);
      scheduleReconnect(roomId, color, 1000);
    });
  }, Math.max(minimumDelay, slot.reconnectBy - Date.now()));
  reconnectionTimers.set(key, timer);
}

async function createMatchRoom(playerA, playerB) {
  const [whitePlayer, blackPlayer] =
    Math.random() < 0.5 ? [playerA, playerB] : [playerB, playerA];

  const whiteSocket = io.sockets.sockets.get(whitePlayer.socketId);
  const blackSocket = io.sockets.sockets.get(blackPlayer.socketId);
  if (!whiteSocket || !blackSocket) return null;

  const gameState = createInitialGameState();
  gameState.players.w.id = whiteSocket.id;
  gameState.players.w.name = whitePlayer.playerName;
  gameState.players.w.userId = whitePlayer.userId;
  gameState.players.w.disconnected = false;
  gameState.players.b.id = blackSocket.id;
  gameState.players.b.name = blackPlayer.playerName;
  gameState.players.b.userId = blackPlayer.userId;
  gameState.players.b.disconnected = false;

  gameState.matchmaking = {
    mode: whitePlayer.mode || blackPlayer.mode || "casual",
    timeControlIndex: whitePlayer.timeControlIndex ?? blackPlayer.timeControlIndex ?? 7,
  };
  gameState.clock = createMatchClock(gameState.matchmaking.timeControlIndex, Date.now());
  const { gameId, roomId } = await createLiveRoom({
    whitePlayer: whitePlayer.userId,
    blackPlayer: blackPlayer.userId,
    live: snapshotRoom(gameState),
  });

  gameState.gameId = gameId;
  gameState.clockServerNow = Date.now();
  rooms.set(roomId, gameState);
  scheduleClock(roomId);

  players.set(whiteSocket.id, {
    roomId,
    color: "w",
    playerName: whitePlayer.playerName,
    userId: whitePlayer.userId,
  });
  players.set(blackSocket.id, {
    roomId,
    color: "b",
    playerName: blackPlayer.playerName,
    userId: blackPlayer.userId,
  });

  whiteSocket.join(roomId);
  blackSocket.join(roomId);

  whiteSocket.emit("matchFound", {
    roomId,
    gameState,
    color: "w",
    chatHistory: gameState.chatHistory,
  });
  blackSocket.emit("matchFound", {
    roomId,
    gameState,
    color: "b",
    chatHistory: gameState.chatHistory,
  });

  io.to(roomId).emit("playerJoined", {
    gameState,
    newPlayer: { color: "b", name: blackPlayer.playerName },
  });

  return roomId;
}

async function awardAbandonmentWin(roomId, abandonedColor) {
  const room = rooms.get(roomId);
  if (!room || !isPlayableStatus(room.status)) return;
  const winnerColor = opponent(abandonedColor);
  const loser = room.players[abandonedColor];
  if (!loser.disconnected || !loser.reconnectBy || loser.reconnectBy > Date.now() || !room.players[winnerColor].id) return;
  if (await expireClock(roomId)) return;
  if (!await finishRoom(roomId, "abandoned", winnerColor)) return;
  io.to(roomId).emit("playerAbandoned", {
    color: abandonedColor,
    winnerColor,
    gameState: room,
  });
}
app.set("disconnectUserSockets", (userId) => io.in(`user:${userId}`).disconnectSockets(true));

io.on("connection", (socket) => {
  console.log(`Player connected: ${socket.id}`);

  socket.join(`user:${socket.user._id}`);
  socket.broadcast.emit("socialUserStatus", { userId: socket.user._id, status: "online" });


  const onSafe = (eventName, handler) => {
    socket.on(eventName, (...args) => {
      if (!isSafeSocketPayload(args)) {
        socket.emit("serverError", { message: "Payload too large" });
        return;
      }
      if (exceedsSocketEventRateLimit(socket.id, eventName)) {
        socket.emit("serverError", { message: "Too many socket events. Please slow down." });
        return;
      }
      Promise.resolve(handler(...args)).catch((error) => {
        captureException(error, { socketEvent: eventName });
        logger.error(`${eventName} handler error`, error);
        socket.emit("serverError", { message: "An unexpected server error occurred" });
      });
    });
  };

  onSafe("joinQueue", async (data = {}) => {
    try {
      removeFromQueue(socket.id);
      cleanupSpectator(socket.id, true);

      const rating = socket.user.rating || 1200;
      const queueEntry = {
        socketId: socket.id,
        userId: socket.user._id,
        playerName: safePlayerName(data.playerName, socket.user.username),
        rating,
        mode: ["casual", "ranked", "blitz", "rapid", "beginner", "intermediate", "advanced"].includes(data.mode) ? data.mode : "casual",
        timeControlIndex: Number.isInteger(data.timeControlIndex) ? data.timeControlIndex : null,
        ratingRange: data.ratingRange || getRatingRange(rating),
      };

      const opponentEntry = findQueuedOpponent(queueEntry);
      if (!opponentEntry) {
        matchmakingQueue.push(queueEntry);
        socket.emit("queueJoined", { queueSize: matchmakingQueue.length });
        broadcastQueueUpdate();
        return;
      }

      removeFromQueue(opponentEntry.socketId);
      const roomId = await createMatchRoom(queueEntry, opponentEntry);
      if (!roomId) {
        matchmakingQueue.push(queueEntry);
        socket.emit("queueJoined", { queueSize: matchmakingQueue.length });
      }
      broadcastQueueUpdate();
    } catch (error) {
      console.error("Join queue error:", error);
      socket.emit("serverError", { message: "Failed to join matchmaking" });
    }
  });

  onSafe("leaveQueue", () => {
    removeFromQueue(socket.id);
    socket.emit("queueLeft", { queueSize: matchmakingQueue.length });
  });

  const onRoomWrite = (event, action) => {
    onSafe(event, (...args) => {
      const roomId = players.get(socket.id)?.roomId;
      return queueRoomWrite(roomId, async () => {
        if (roomId !== players.get(socket.id)?.roomId) return;
        await expireClock(roomId);
        return action(...args);
      });
    });
  };

  // Create a new room
  onSafe("createRoom", async (data) => {
    try {
      removeFromQueue(socket.id);
      cleanupSpectator(socket.id, true);
      const playerName = safePlayerName(data?.playerName, socket.user.username);

      const gameState = createInitialGameState();
      gameState.players.w.id = socket.id;
      gameState.players.w.name = playerName;
      gameState.players.w.userId = socket.user._id;
      gameState.players.w.disconnected = false;

      gameState.clock = createMatchClock(data?.timeControlIndex);
      // Create game document
      const { gameId, roomId } = await createLiveRoom({
        whitePlayer: socket.user._id,
        live: snapshotRoom(gameState),
      });

      gameState.gameId = gameId;
      gameState.clockServerNow = Date.now();
      rooms.set(roomId, gameState);
      players.set(socket.id, {
        roomId,
        color: "w",
        playerName,
        userId: socket.user._id,
      });

      socket.join(roomId);
      socket.emit("roomCreated", {
        roomId,
        gameState,
        chatHistory: gameState.chatHistory,
      });
      console.log(`Room ${roomId} created by ${playerName}`);
    } catch (error) {
      console.error("Create room error:", error);
      socket.emit("serverError", { message: "Failed to create room" });
    }
  });

  // Join an existing room
  onSafe("joinRoom", (data) => queueRoomWrite(normalizeRoomCode(data?.roomId), async () => {
    try {
      removeFromQueue(socket.id);
      cleanupSpectator(socket.id, true);
      const { roomId } = data;
      const playerName = safePlayerName(data?.playerName, socket.user.username);
      const normalizedRoomId = normalizeRoomCode(roomId);
      if (!normalizedRoomId) {
        socket.emit("serverError", { message: "Invalid room code" });
        return;
      }

      const roomData = rooms.get(normalizedRoomId);
      if (!roomData) {
        socket.emit("serverError", { message: "Room not found" });
        return;
      }

      const gameState = roomData;
      if (["w", "b"].some((c) => String(gameState.players[c].userId) === String(socket.user._id))) {
        socket.emit("serverError", { message: "You are already in this room" });
        return;
      }

      // Check if room is full
      if (gameState.players.w.userId && gameState.players.b.userId) {
        socket.emit("serverError", { message: "Room is full" });
        return;
      }

      // Assign color (prefer black if white is taken)
      let color = "b";
      if (!gameState.players.w.userId) {
        color = "w";
      }

      const now = Date.now();
      const next = {
        ...gameState,
        players: { ...gameState.players, [color]: {
          id: socket.id, name: playerName, userId: socket.user._id, disconnected: false, reconnectBy: null,
        } },
        clock: startMatchClock(gameState.clock, now),
      };
      const otherColor = opponent(color);
      const other = next.players[otherColor];
      if (other.disconnected && !other.reconnectBy) {
        next.players[otherColor] = { ...other, reconnectBy: now + RECONNECTION_GRACE_MS };
      }
      if (!await seatPlayer(roomData.gameId, color, socket.user._id, snapshotRoom(next))) {
        socket.emit("serverError", { message: "Room is full or game has ended" });
        return;
      }
      Object.assign(gameState, next, { clockServerNow: Date.now() });
      scheduleClock(normalizedRoomId);
      scheduleReconnect(normalizedRoomId, otherColor);

      players.set(socket.id, {
        roomId: normalizedRoomId,
        color,
        playerName,
        userId: socket.user._id,
      });
      socket.join(normalizedRoomId);

      // Notify the joining player directly with room info and assigned color
      socket.emit("joinedRoom", {
        roomId: normalizedRoomId,
        gameState,
        color,
        chatHistory: gameState.chatHistory,
      });

      // Notify both players that someone joined
      io.to(normalizedRoomId).emit("playerJoined", {
        gameState,
        newPlayer: { color, name: playerName },
      });

      console.log(`${playerName} joined room ${normalizedRoomId} as ${color}`);
    } catch (error) {
      console.error("Join room error:", error);
      socket.emit("serverError", { message: "Failed to join room" });
    }
  }));

  onSafe("spectateRoom", (data = {}) => {
    try {
      removeFromQueue(socket.id);
      const roomId = normalizeRoomCode(data.roomId);
      if (!roomId) {
        socket.emit("serverError", { message: "Room ID is required" });
        return;
      }

      if (players.has(socket.id)) {
        socket.emit("serverError", { message: "Players cannot spectate a room" });
        return;
      }

      const roomData = rooms.get(roomId);
      if (!roomData) {
        socket.emit("serverError", { message: "Room not found" });
        return;
      }

      const currentSpectatorRoom = spectatorRooms.get(socket.id);
      if (currentSpectatorRoom && currentSpectatorRoom !== roomId) {
        cleanupSpectator(socket.id, true);
      }

      socket.join(roomId);
      spectatorRooms.set(socket.id, roomId);
      if (!spectators.has(roomId)) {
        spectators.set(roomId, new Set());
      }
      spectators.get(roomId).add(socket.id);

      roomData.clockServerNow = Date.now();
      socket.emit("spectatedRoom", {
        roomId,
        gameState: roomData,
        chatHistory: roomData.chatHistory || [],
        spectatorCount: getSpectatorCount(roomId),
      });
      emitSpectatorCount(roomId);
    } catch (error) {
      console.error("Spectate room error:", error);
      socket.emit("serverError", { message: "Failed to spectate room" });
    }
  });

  onSafe("rejoinRoom", (data) => queueRoomWrite(normalizeRoomCode(data?.roomId), async () => {
    try {
      removeFromQueue(socket.id);
      cleanupSpectator(socket.id, true);
      const roomId = normalizeRoomCode(data.roomId);
      if (!roomId) {
        socket.emit("serverError", { message: "Room is required" });
        return;
      }

      const user = socket.user;
      if (!user?._id) {
        socket.emit("serverError", { message: "User not found" });
        return;
      }

      const [stored] = rooms.has(roomId) ? [] : await loadLiveRooms(roomId);
      const roomData = rooms.get(roomId) || (stored && restoreRoom(stored));
      if (!roomData) {
        socket.emit("roomUnavailable", { message: "Room not found" });
        return;
      }

      const color = ["w", "b"].find((side) => roomData.players[side].userId === user._id);
      if (!color) {
        socket.emit("roomUnavailable", { message: "Player is not in this room" });
        return;
      }

      await expireClock(roomId);
      if (!socket.connected) return;
      const playerSlot = roomData.players[color];
      const oldSocket = playerSlot.id;
      const otherColor = opponent(color);
      const other = roomData.players[otherColor];
      const next = {
        ...roomData,
        players: { ...roomData.players, [color]: {
          ...playerSlot, id: socket.id, disconnected: false, reconnectBy: null,
        } },
      };
      if (isPlayableStatus(roomData.status)) {
        if (other.disconnected && !other.reconnectBy) {
          next.players[otherColor] = { ...other, reconnectBy: Date.now() + RECONNECTION_GRACE_MS };
        }
        if (!await updateLiveRoom(roomData.gameId, snapshotRoom(next))) return;
      }
      if (!socket.connected) return;
      Object.assign(roomData, next, { clockServerNow: Date.now() });
      if (oldSocket && oldSocket !== socket.id) {
        players.delete(oldSocket);
        io.sockets.sockets.get(oldSocket)?.leave(roomId);
      }
      clearReconnectTimer(roomId, color);
      scheduleReconnect(roomId, otherColor);

      players.set(socket.id, {
        roomId,
        color,
        playerName: roomData.players[color].name,
        userId: user._id,
      });
      socket.join(roomId);

      socket.emit("rejoinedRoom", {
        roomId,
        gameState: roomData,
        color,
        chatHistory: roomData.chatHistory,
      });

      socket.to(roomId).emit("playerRejoined", {
        gameState: roomData,
        color,
        name: playerSlot.name,
      });
    } catch (error) {
      console.error("Rejoin room error:", error);
      socket.emit("serverError", { message: "Failed to rejoin room" });
    }
  }));

  // Handle move
  onRoomWrite("makeMove", async (data) => {
    try {
      const { fromRow, fromCol, toRow, toCol, promotion } = data;
      if (![fromRow, fromCol, toRow, toCol].every((value) => Number.isInteger(value) && value >= 0 && value <= 7)) {
        socket.emit("serverError", { message: "Invalid move coordinates" });
        return;
      }
      if (promotion && !["q", "r", "b", "n"].includes(String(promotion).toLowerCase())) {
        socket.emit("serverError", { message: "Invalid promotion piece" });
        return;
      }
      const player = players.get(socket.id);

      if (!player) {
        socket.emit("serverError", { message: "Not in a room" });
        return;
      }

      const roomData = rooms.get(player.roomId);
      if (!roomData) {
        socket.emit("serverError", { message: "Room not found" });
        return;
      }

      const gameState = roomData;

      if (!isPlayableStatus(gameState.status)) {
        socket.emit("serverError", { message: "Game is over" });
        return;
      }

      // Validate turn
      if (gameState.turn !== player.color) {
        socket.emit("serverError", { message: "Not your turn" });
        return;
      }

      // Validate move
      if (!isValidMove(gameState, fromRow, fromCol, toRow, toCol)) {
        socket.emit("serverError", { message: "Invalid move" });
        return;
      }

      if (!gameState.players.w.userId || !gameState.players.b.userId) {
        socket.emit("serverError", { message: "Wait for another player to join" });
        return;
      }

      const nextState = {
        ...structuredClone(gameState),
        players: gameState.players,
        chatHistory: gameState.chatHistory,
      };
      const piece = gameState.board[fromRow][fromCol];
      applyMove(nextState, fromRow, fromCol, toRow, toCol, promotion);
      const move = {
        from: `${String.fromCharCode(97 + fromCol)}${8 - fromRow}`,
        to: `${String.fromCharCode(97 + toCol)}${8 - toRow}`,
        piece,
        timestamp: new Date().toISOString(),
      };
      if (piece?.[1] === "P" && (toRow === 0 || toRow === 7)) {
        move.promotion = String(promotion || "q").toLowerCase();
      }

      let result;
      if (nextState.status === "checkmate") result = player.color === "w" ? "white" : "black";
      if (["stalemate", "draw-50move", "draw-repetition"].includes(nextState.status)) result = "draw";

      const now = Date.now();
      if (await expireClock(player.roomId, now)) return;
      nextState.clock = updateMatchClock(gameState.clock, now, result ? null : nextState.turn);
      if (result) nextState.winnerColor = result === "draw" ? null : player.color;
      const saved = await saveOnlineGame(
        roomData.gameId,
        move,
        result && { result, status: nextState.status },
        snapshotRoom(nextState),
      );
      if (!saved) {
        socket.emit("serverError", { message: "Game is over" });
        return;
      }
      Object.assign(gameState, nextState, { drawOfferFrom: null, clockServerNow: Date.now() });
      scheduleClock(player.roomId);

      // Broadcast move to all players in room
      io.to(player.roomId).emit("moveMade", {
        gameState,
        move: { fromRow, fromCol, toRow, toCol },
      });

      console.log(
        `Move made in room ${player.roomId}: ${fromRow},${fromCol} -> ${toRow},${toCol}`,
      );
    } catch (error) {
      console.error("Make move error:", error);
      socket.emit("serverError", { message: "Failed to make move" });
    }
  });

  onRoomWrite("drawOffer", () => {
    const player = players.get(socket.id);
    if (!player) {
      socket.emit("serverError", { message: "Not in a room" });
      return;
    }

    const room = rooms.get(player.roomId);
    if (!room || !isPlayableStatus(room.status) || !room.players[opponent(player.color)].userId) return;
    room.drawOfferFrom = player.color;
    socket.to(player.roomId).emit("drawOffer", {
      fromColor: player.color,
      fromName: player.playerName,
    });
  });

  onRoomWrite("drawDeclined", () => {
    const player = players.get(socket.id);
    if (!player) {
      return;
    }
    const room = rooms.get(player.roomId);
    if (room?.drawOfferFrom !== opponent(player.color)) return;
    room.drawOfferFrom = null;
    socket.to(player.roomId).emit("drawDeclined");
  });

  onRoomWrite("drawAccepted", async () => {
    try {
      const player = players.get(socket.id);
      if (!player) {
        socket.emit("serverError", { message: "Not in a room" });
        return;
      }

      const roomData = rooms.get(player.roomId);
      if (!roomData) {
        socket.emit("serverError", { message: "Room not found" });
        return;
      }

      if (!isPlayableStatus(roomData.status) || roomData.drawOfferFrom !== opponent(player.color)) return;
      if (!await finishRoom(player.roomId, "draw", null)) return;
      roomData.drawOfferFrom = null;

      io.to(player.roomId).emit("drawAccepted", {
        gameState: roomData,
      });
    } catch (error) {
      console.error("Accept draw error:", error);
      socket.emit("serverError", { message: "Failed to accept draw" });
    }
  });

  onRoomWrite("resign", async () => {
    const player = players.get(socket.id);
    if (!player) {
      socket.emit("serverError", { message: "Not in a room" });
      return;
    }

    const roomData = rooms.get(player.roomId);
    if (!roomData || !isPlayableStatus(roomData.status)) {
      return;
    }

    const winnerColor = opponent(player.color);
    if (!await finishRoom(player.roomId, "resigned", winnerColor)) return;

    io.to(player.roomId).emit("playerResigned", {
      color: player.color,
      winnerColor,
      gameState: roomData,
    });
  });

  const cleanupPlayer = async (socket, notify = true) => {
    const player = players.get(socket.id);
    if (!player) return;

    const roomData = rooms.get(player.roomId);
    if (roomData) {
      const gameState = roomData;
      clearReconnectTimer(player.roomId, player.color);

      const leavingColor = player.color;
      const opponentColor = opponent(leavingColor);
      const leavingSlot = gameState.players[leavingColor];
      const opponentSlot = gameState.players[opponentColor];
      const opponentUserId = opponentSlot?.userId;

      if (opponentUserId && isPlayableStatus(gameState.status)) {
        if (!await finishRoom(player.roomId, "abandoned", opponentColor)) return;
        io.to(player.roomId).emit("playerAbandoned", { winnerColor: opponentColor, gameState });
      } else if (isPlayableStatus(gameState.status)) {
        if (!await updateLiveRoom(gameState.gameId, snapshotRoom(gameState), true)) return;
      }

      leavingSlot.id = null;
      leavingSlot.disconnected = false;
      leavingSlot.reconnectBy = null;

      // If both players are gone, save the game as ended
      if (!gameState.players.w.id && !gameState.players.b.id) {
        try {
          const roomSpectators = spectators.get(player.roomId);
          if (roomSpectators) {
            roomSpectators.forEach((spectatorSocketId) => {
              const spectatorSocket = io.sockets.sockets.get(spectatorSocketId);
              spectatorSocket?.leave(player.roomId);
              spectatorRooms.delete(spectatorSocketId);
              spectatorSocket?.emit("roomClosed", {
                roomId: player.roomId,
                message: "Game ended and room was closed",
              });
            });
            spectators.delete(player.roomId);
          }

          rooms.delete(player.roomId);
        } catch (error) {
          console.error("Save game error:", error);
        }
      } else if (notify) {
        io.to(player.roomId).emit("playerLeft", {
          color: player.color,
          name: player.playerName,
        });
      }
    }

    players.delete(socket.id);
  };

  const markPlayerDisconnected = (socket) => {
    const player = players.get(socket.id);
    if (!player || shuttingDown) return;
    return queueRoomWrite(player.roomId, async () => {
      if (players.get(socket.id) !== player) return;
      players.delete(socket.id);
      const room = rooms.get(player.roomId);
      if (!room || room.players[player.color].id !== socket.id) return;
      const slot = room.players[player.color];
      slot.id = null;
      if (!isPlayableStatus(room.status)) {
        if (!room.players[opponent(player.color)].id) rooms.delete(player.roomId);
        return;
      }
      slot.disconnected = true;
      slot.reconnectBy = Date.now() + RECONNECTION_GRACE_MS;
      try {
        await updateLiveRoom(room.gameId, snapshotRoom(room));
      } finally {
        scheduleReconnect(player.roomId, player.color);
        room.clockServerNow = Date.now();
        io.to(player.roomId).emit("playerDisconnected", {
          color: player.color, name: slot.name, reconnectBy: slot.reconnectBy, gameState: room,
        });
      }
    });
  };

  onRoomWrite("leaveRoom", async () => {
    const player = players.get(socket.id);
    if (player) {
      await cleanupPlayer(socket, true);
      socket.leave(player.roomId);
      socket.emit("leftRoom");
      return;
    }

    if (spectatorRooms.has(socket.id)) {
      cleanupSpectator(socket.id, true);
      socket.emit("leftRoom");
      return;
    }

    socket.emit("leftRoom");
  });

  // Handle disconnect
  onSafe("disconnect", async () => {
    removeFromQueue(socket.id);
    await markPlayerDisconnected(socket);
    cleanupSpectator(socket.id);
    chatRateLimits.delete(socket.id);
    for (const key of socketEventRateLimits.keys()) {
      if (key.startsWith(`${socket.id}:`)) socketEventRateLimits.delete(key);
    }
    socket.broadcast.emit("socialUserStatus", { userId: socket.user._id, status: "offline" });
    console.log(`Player disconnected: ${socket.id}`);
  });

  // Room chat messages
  onSafe("sendMessage", (data) => {
    try {
      const player = players.get(socket.id);
      const spectatorRoomId = spectatorRooms.get(socket.id);
      const activeRoomId = player?.roomId || spectatorRoomId;
      if (!activeRoomId) {
        socket.emit("serverError", { message: "Not in a room" });
        return;
      }

      if (exceedsChatRateLimit(socket.id)) {
        socket.emit("serverError", {
          message: "Rate limit exceeded: max 5 messages per 5 seconds",
        });
        return;
      }

      const roomData = rooms.get(activeRoomId);
      if (!roomData) {
        socket.emit("serverError", { message: "Room not found" });
        return;
      }

      const rawText = String(data.text || "");
      if (rawText.length > CHAT_MAX_LENGTH) {
        socket.emit("serverError", {
          message: `Message too long (max ${CHAT_MAX_LENGTH} characters)`,
        });
        return;
      }

      const sanitizedText = censorBlockedWords(stripHtmlTags(rawText)).trim();
      const chatMessage = {
        userId: socket.user._id,
        username: socket.user.username,
        text: sanitizedText,
        timestamp: new Date().toISOString(),
      };

      if (!chatMessage.text) return;

      roomData.chatHistory = roomData.chatHistory || [];
      roomData.chatHistory.push(chatMessage);
      if (roomData.chatHistory.length > 50) {
        roomData.chatHistory.shift();
      }

      io.to(activeRoomId).emit("chatMessage", chatMessage);
    } catch (error) {
      console.error("Chat message error:", error);
      socket.emit("serverError", { message: "Failed to send message" });
    }
  });


  onSafe("socialTyping", (data = {}) => {
    const conversationId = String(data.conversationId || "");
    if (!conversationId) return;
    socket.to(`conversation:${conversationId}`).emit("socialTyping", {
      conversationId,
      userId: socket.user._id,
      username: socket.user.username,
      isTyping: Boolean(data.isTyping),
    });
  });

  onSafe("joinConversation", (data = {}) => {
    const conversationId = String(data.conversationId || "").trim();
    if (!conversationId) return;
    socket.join(`conversation:${conversationId}`);
  });

  onSafe("leaveConversation", (data = {}) => {
    const conversationId = String(data.conversationId || "").trim();
    if (!conversationId) return;
    socket.leave(`conversation:${conversationId}`);
  });

  onSafe("socialMessage", async (data = {}) => {
    try {
      const conversationId = String(data.conversationId || "").trim();
      const text = stripHtmlTags(String(data.text || "")).trim().slice(0, 1000);
      if (!conversationId || !text) return;
      const conversation = await Conversation.findById(conversationId);
      if (!conversation) {
        socket.emit("serverError", { message: "Conversation not found" });
        return;
      }
      const isAllowed = conversation.type === "public" || conversation.participants.some((id) => String(id) === String(socket.user._id));
      if (!isAllowed) {
        socket.emit("serverError", { message: "Not allowed" });
        return;
      }
      const message = { sender: socket.user._id, senderName: socket.user.username, text, readBy: [socket.user._id] };
      conversation.messages.push(message);
      if (conversation.messages.length > 300) conversation.messages = conversation.messages.slice(-300);
      conversation.lastMessageAt = new Date();
      await conversation.save();
      const savedMessage = conversation.messages[conversation.messages.length - 1];
      io.to(`conversation:${conversationId}`).emit("socialMessage", { conversationId, message: savedMessage });
    } catch (error) {
      console.error("Social message error:", error);
      socket.emit("serverError", { message: "Failed to send message" });
    }
  });

  onSafe("getRooms", () => {
    const roomList = Array.from(rooms.entries()).map(([id, state]) => ({
      id,
      players: {
        w: state.players.w.name,
        b: state.players.b.name,
      },
      spectatorCount: getSpectatorCount(id),
      isFull: Boolean(state.players.w.userId && state.players.b.userId),
      status: state.status,
    }));
    socket.emit("roomsList", roomList);
  });
});

const PORT = process.env.PORT || 3001;

// Central Express error handler
app.use(errorHandler);

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    logger.error(`Port ${PORT} is already in use. Stop the existing server or change PORT.`);
    return;
  }
  captureException(error, { area: "http_server" });
  logger.error("HTTP server error", error);
});

async function startServer() {
  const status = await checkDatabase();
  if (status.ok) {
    for (const room of await loadLiveRooms()) restoreRoom(room);
    logger.info("Connected to PostgreSQL with Prisma");
  } else if (isProduction) {
    fatalConfigError(`PostgreSQL connection unavailable: ${status.message}`);
  } else {
    logger.warn("PostgreSQL connection unavailable");
  }
  server.listen(PORT, "0.0.0.0", () => logger.info(`Chess server running on port ${PORT}`));
}

startServer().catch((error) => {
  logger.error("Could not restore live rooms", error);
  fatalConfigError("Database startup failed");
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received. Closing HTTP server and Prisma connection.`);
  for (const timer of [...clockTimers.values(), ...reconnectionTimers.values()]) clearTimeout(timer);
  io.close(async () => {
    await Promise.allSettled(roomWrites.values());
    try { await disconnectPrisma(); } catch (error) { logger.error("Prisma disconnect failed", error); }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
