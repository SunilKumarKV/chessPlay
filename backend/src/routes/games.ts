// @ts-nocheck
import express from "express";
import { Chess } from "chess.js";
import { prisma } from "../config/prisma";
import { findActiveRoomForUserId } from "../activeRooms";
import { createHistoryGame, listGameHistory, playerId, readHistoryGame } from "../repositories/gameHistoryRepository";
import User from "../models/User";
import auth from "../middleware/auth";
const router = express.Router();
const VALID_RESULTS = /* @__PURE__ */ new Set(["white", "black", "draw"]);
const VALID_COLORS = /* @__PURE__ */ new Set(["w", "b"]);
const MAX_PAGE_SIZE = 50;

function parsePositiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function requestUserId(req) {
  return String(req.user?.userId || '');
}

function settingsDocumentId(userId) {
  return `user_settings:${userId}`;
}

async function canViewGameHistory(targetUser, currentUserId) {
  const id = targetUser._id || targetUser.id;
  if (id === currentUserId) return true;
  const record = await prisma.documentRecord.findUnique({ where: { id: settingsDocumentId(id) } });
  const visibility = record?.data?.privacy?.gameHistoryVisibility || targetUser.settings?.privacy?.gameHistoryVisibility;
  if (visibility === "friends") return (targetUser.friends || []).some((friend) => playerId(friend) === currentUserId);
  if (visibility) return visibility === "public";
  return targetUser.privacy?.gameHistory !== false;
}

function normalizeMoves(moves) {
  const game = new Chess();
  return moves.map((move) => {
    const { from, to, promotion } = move || {};
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) throw new Error("Invalid square");
    const played = game.move({ from, to, promotion: promotion && String(promotion).toLowerCase() });
    const timestamp = new Date(move.timestamp ?? Date.now());
    return {
      from: played.from,
      to: played.to,
      piece: played.color + played.piece.toUpperCase(),
      ...(played.promotion ? { promotion: played.promotion } : {}),
      ...(Number.isFinite(timestamp.getTime()) ? { timestamp: timestamp.toISOString() } : {}),
    };
  });
}

function buildLeaderboardRow(user, stats) {
  const statData = stats || user;
  const gamesPlayed = Number(statData.gamesPlayed || 0);
  const wins = Number(statData.gamesWon || 0);
  const losses = Number(statData.gamesLost || 0);
  const draws = Number(statData.gamesDrawn || 0);

  return {
    username: user.username,
    rating: Number.isFinite(user.rating) ? user.rating : null,
    wins,
    losses,
    draws,
    gamesPlayed,
    isSupporter: Boolean(user.isSupporter || user.isPremium),
    adsDisabled: Boolean(user.adsDisabled),
    selectedBadge: user.selectedBadge || (user.isSupporter || user.isPremium ? 'supporter' : 'new-player'),
  };
}

function sortLeaderboard(rows, mode) {
  return rows.sort((a, b) => {
    if (mode === 'rating' || mode === 'all') {
      if ((b.rating || 0) !== (a.rating || 0)) return (b.rating || 0) - (a.rating || 0);
    }
    if (mode === 'wins' || mode === 'all') {
      if (b.wins !== a.wins) return b.wins - a.wins;
    }
    if (mode === 'gamesPlayed' || mode === 'all') {
      if (b.gamesPlayed !== a.gamesPlayed) return b.gamesPlayed - a.gamesPlayed;
    }
    if (a.username < b.username) return -1;
    if (a.username > b.username) return 1;
    return 0;
  });
}

router.get('/history', auth, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1);
    const limit = parsePositiveInt(req.query.limit, 10, MAX_PAGE_SIZE);
    const skip = (page - 1) * limit;
    const currentUserId = requestUserId(req);
    const targetUserId = req.query.userId ? String(req.query.userId) : currentUserId;

    const targetUser = await User.findById(targetUserId) || await prisma.user.findUnique({ where: { id: targetUserId } });
    if (!targetUser || targetUser.deletedAt || targetUser.isBanned) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!(await canViewGameHistory(targetUser, currentUserId))) {
      return res.status(403).json({ message: 'This game history is private' });
    }

    const { total, games } = await listGameHistory(targetUserId, skip, limit);

    res.json({
      games,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Game history error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/record', auth, async (req, res) => {
  try {
    const { moves, playerColor = 'w', result, aiOpponent, aiDifficulty } = req.body || {};

    if (!Array.isArray(moves)) {
      return res.status(400).json({ message: 'Moves are required' });
    }
    if (moves.length > 500) {
      return res.status(400).json({ message: 'Too many moves' });
    }
    if (!VALID_RESULTS.has(String(result))) {
      return res.status(400).json({ message: 'Invalid game result' });
    }
    if (!VALID_COLORS.has(playerColor)) {
      return res.status(400).json({ message: 'Invalid player color' });
    }

    let parsedMoves;
    try {
      parsedMoves = normalizeMoves(moves);
    } catch {
      return res.status(400).json({ message: "Moves must be a legal sequence from the starting position" });
    }

    const currentUserId = requestUserId(req);
    const whitePlayer = playerColor === "w" ? currentUserId : null;
    const blackPlayer = playerColor === "b" ? currentUserId : null;
    const record = await createHistoryGame({
      whitePlayer, blackPlayer, result,
      winner: result === "white" ? whitePlayer : result === "black" ? blackPlayer : null,
      status: "COMPLETED",
      moves: parsedMoves,
      aiOpponent: aiOpponent === true,
      ...(aiOpponent === true && Number.isInteger(aiDifficulty) ? { aiDifficulty } : {}),
      type: aiOpponent === true ? "ai" : "local",
      endTime: new Date().toISOString(),
    });
    res.status(201).json({ game: await readHistoryGame(record.id) });
  } catch (error) {
    console.error('Record game error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/leaderboard', async (req, res) => {
  try {
    const limit = parsePositiveInt(req.query.limit, 50, MAX_PAGE_SIZE);
    const allowedModes = new Set(['all', 'rating', 'wins', 'gamesPlayed']);
    const requestedMode = String(req.query.mode || '').trim();
    const mode = allowedModes.has(requestedMode) ? requestedMode : 'all';
    const search = String(req.query.search || '').trim().slice(0, 40);

    const where = { deletedAt: null };
    if (search) {
      where.username = { contains: search, mode: 'insensitive' };
    }

    const [legacyUsers, documents] = await Promise.all([
      prisma.user.findMany({ where, select: {
        id: true, mongoUserId: true, username: true, rating: true, isPremium: true,
      } }),
      prisma.documentRecord.findMany({ where: { collection: "User" } }),
    ]);
    const activeUsers = documents
      .filter(({ data }) => data?.username && !data.deletedAt && !data.isBanned)
      .map(({ id, data }) => ({ ...data, id }));
    const documentIds = new Set(documents.map(({ id }) => id));
    const legacy = legacyUsers.filter((user) => !documentIds.has(user.id) && !documentIds.has(user.mongoUserId));
    const users = [...activeUsers.filter((user) => user.username.toLowerCase().includes(search.toLowerCase())), ...legacy];

    const stats = await prisma.stats.findMany({
      where: {
        userId: { in: users.map((user) => user.id) },
      },
    });
    const statsByUserId = new Map(stats.map((entry) => [entry.userId, entry.data || {}]));

    const leaderboard = sortLeaderboard(
      users.map((user) => buildLeaderboardRow(user, statsByUserId.get(user.id))),
      mode,
    ).slice(0, limit).map((row, index) => ({ rank: index + 1, ...row }));

    res.set('Cache-Control', 'public, max-age=30');
    res.json({ leaderboard, meta: { limit, mode, search } });
  } catch (error) {
    console.error('Leaderboard error:', error);
    res.status(500).json({ message: 'Unable to load leaderboard' });
  }
});

router.get('/active-room', auth, async (req, res) => {
  try {
    const activeRoom = findActiveRoomForUserId(requestUserId(req));
    res.json({ activeRoom });
  } catch (error) {
    console.error('Active room lookup error:', error);
    res.status(500).json({ message: 'Unable to load active room' });
  }
});

router.get('/:gameId', auth, async (req, res) => {
  try {
    const currentUserId = requestUserId(req);
    const game = await readHistoryGame(req.params.gameId);

    if (!game) {
      return res.status(404).json({ message: 'Game not found' });
    }
    if (game.whitePlayerId !== currentUserId && game.blackPlayerId !== currentUserId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    res.json({ game });
  } catch (error) {
    console.error('Game details error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});
export default router;
