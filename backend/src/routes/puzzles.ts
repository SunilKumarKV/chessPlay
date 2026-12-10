// @ts-nocheck
import crypto from "crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { Chess } from "chess.js";
import { hasPlanAccess } from "../services/planAccess";
import Puzzle from "../models/Puzzle";
import User from "../models/User";
import { validateBody } from "../middleware/validate";
import { getJwtSecret, getRequestAccessToken, requiresEmailVerification } from "../utils/security";
import logger from "../utils/safeLogger";
import {
  incrementPuzzleCounters, insertPuzzleDocument, readAttempts, readPuzzleDocument, readUsage,
  rewardPuzzleSolve, selectDailyPuzzle, selectTrainingPuzzle, updatePuzzleDocument,
  wasPreviouslyIssued, withPuzzleOwner,
} from "../repositories/puzzleProgressRepository";

const router = express.Router();
const VALID_DIFFICULTIES = new Set(["beginner", "intermediate", "advanced", "master"]);
const PREMIUM_DIFFICULTIES = new Set(["advanced", "master"]);
const PLAN_LIMITS = {
  guest: 2,
  free: 5,
  premium_basic: 25,
  premium_pro: 100,
  premium_lifetime: 200,
};

const attemptLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

const validatePuzzleHint = validateBody({
  moveIndex: { max: 3, pattern: /^\d*$/ },
  revision: { max: 10, pattern: /^\d*$/ },
});

const validatePuzzleSubmit = validateBody({
  move: { required: true, max: 5, pattern: /^[a-h][1-8][a-h][1-8][qrbn]?$/i },
  moveIndex: { required: true, max: 3, pattern: /^\d+$/ },
  revision: { max: 10, pattern: /^\d*$/ },
});

function normalizeUci(value) {
  return String(value || "").trim().toLowerCase().slice(0, 5);
}

function isValidUci(move) {
  return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move);
}

function dateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function difficultyFromRating(rating) {
  const value = Number(rating) || 0;
  if (value <= 1100) return "beginner";
  if (value <= 1700) return "intermediate";
  if (value <= 2400) return "advanced";
  return "master";
}

function userPlan(user) {
  if (!user) return "guest";
  if (!hasPlanAccess(user)) return "free";
  if (user.plan === "pro" || user.supporterPlan === "pro") return "premium_basic";
  if (user.plan === "premium" || user.supporterPlan === "premium") return "premium_pro";
  if (user.plan === "lifetime" || user.supporterPlan === "lifetime" || user.plan === "supporter_yearly" || user.supporterPlan === "supporter_yearly") return "premium_lifetime";
  if (user.isPremium || user.isSupporter || user.plan === "supporter_monthly" || user.supporterPlan === "supporter_monthly") {
    return "premium_basic";
  }
  return "free";
}

function ownerFromRequest(req) {
  if (req.puzzleUser) {
    return {
      ownerType: "user",
      ownerKey: `user:${req.puzzleUser._id}`,
      userId: req.puzzleUser._id,
      guestKey: "",
      plan: userPlan(req.puzzleUser),
    };
  }

  const fingerprint = [
    req.ip,
    req.headers["user-agent"] || "",
  ].join("|");
  const guestKey = crypto.createHash("sha256").update(fingerprint).digest("hex");
  return {
    ownerType: "guest",
    ownerKey: `guest:${guestKey}`,
    userId: null,
    guestKey,
    plan: "guest",
  };
}

function limitPayload(owner, usage, day = dateKey()) {
  const limit = PLAN_LIMITS[owner.plan] ?? PLAN_LIMITS.guest;
  const used = usage?.used || 0;
  return {
    plan: owner.plan,
    dateKey: day,
    limit,
    used,
    remaining: Math.max(limit - used, 0),
    isPremium: owner.plan.startsWith("premium_"),
  };
}

async function optionalAuth(req, res, next) {
  const token = getRequestAccessToken(req);
  if (!token) return next();
  try {
    const secret = getJwtSecret("access");
    if (!secret) return next();
    const decoded = jwt.verify(token, secret);
    if (decoded?.type !== "access" || !decoded.userId) return res.status(401).json({ message: "Invalid session." });
    const user = await User.findById(decoded.userId).select(
      "plan supporterPlan planStatus planExpiresAt supporterExpiresAt isPremium isSupporter puzzlesSolved puzzleRating highestPuzzleRating tokenVersion deletedAt isBanned emailVerified",
    );
    if (!user || user.deletedAt || user.isBanned || decoded.tokenVersion !== (user.tokenVersion || 0)) {
      return res.status(401).json({ message: "Sign in again to continue puzzle training." });
    }
    if (requiresEmailVerification(user)) return res.status(403).json({ message: "Email verification required." });
    req.puzzleUser = user;
  } catch {
    return res.status(401).json({ message: "Sign in again to continue puzzle training." });
  }
  next();
}

router.use(optionalAuth);

function applyUci(game, move) {
  const uci = normalizeUci(move);
  if (!isValidUci(uci)) return null;
  try {
    return game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
  } catch {
    return null;
  }
}

function presentedPosition(puzzle) {
  const game = new Chess(puzzle.fen);
  const initialMove = normalizeUci(puzzle.moves?.[0]);
  let nextMoveIndex = 0;
  if (initialMove && applyUci(game, initialMove)) {
    nextMoveIndex = 1;
  }
  return { fen: game.fen(), nextMoveIndex, initialMove };
}

function buildGameAtIndex(puzzle, moveIndex) {
  const game = new Chess(puzzle.fen);
  for (let index = 0; index < moveIndex; index += 1) {
    if (!applyUci(game, puzzle.moves[index])) {
      throw new Error("Puzzle line is not legal.");
    }
  }
  return game;
}

function primaryTheme(puzzle) {
  const themes = Array.isArray(puzzle.themes) ? puzzle.themes : [];
  return themes.find((theme) => !["short", "long", "veryLong", "middlegame", "endgame", "opening"].includes(theme)) || themes[0] || "tactic";
}

function explanationFor(puzzle) {
  const theme = primaryTheme(puzzle);
  const themeText = {
    advantage: "Improve the position with a forcing move before your opponent can recover.",
    attraction: "Pull a defender or king onto a vulnerable square, then use the new alignment.",
    discoveredAttack: "Move one piece with tempo to reveal an attack from another piece.",
    fork: "Use one move to attack two targets, making one of them impossible to save.",
    mate: "Force the king into a position where every legal escape is covered.",
    mateIn2: "Look for the forcing first move, then verify the opponent has no useful escape.",
    pin: "Exploit a piece that cannot move without exposing something more valuable.",
    sacrifice: "Give material only when the forced continuation wins more or ends the game.",
    skewer: "Attack the more valuable piece first so it must move and expose the piece behind it.",
    endgame: "Reduce the position to king activity, passed pawns, and exact move order.",
    opening: "Notice the tactical consequence of development, king safety, or an early pawn break.",
  };
  const difficultyOrder = ["beginner", "intermediate", "advanced", "master"];
  const nextDifficulty = difficultyOrder[Math.min(difficultyOrder.indexOf(puzzle.difficulty) + 1, difficultyOrder.length - 1)] || "beginner";
  return {
    themeName: theme,
    difficulty: puzzle.difficulty,
    rating: puzzle.rating,
    whatYouLearned: themeText[theme] || "Search candidate moves by checks, captures, threats, and loose pieces.",
    explanation: themeText[theme] || "This tactic is solved by following the most forcing line and checking each reply.",
    nextRecommendedDifficulty: nextDifficulty,
  };
}

function publicPuzzle(puzzle) {
  const position = presentedPosition(puzzle);
  const playerMoveCount = Math.max(Math.ceil((puzzle.moves.length - position.nextMoveIndex) / 2), 1);
  return {
    id: puzzle._id,
    puzzleId: puzzle.puzzleId,
    fen: position.fen,
    initialMove: position.initialMove,
    moveIndex: position.nextMoveIndex,
    solutionLength: puzzle.moves.length,
    playerMoveCount,
    rating: puzzle.rating,
    ratingDeviation: puzzle.ratingDeviation,
    popularity: puzzle.popularity,
    nbPlays: puzzle.nbPlays,
    themes: puzzle.themes,
    theme: primaryTheme(puzzle),
    gameUrl: puzzle.gameUrl,
    openingTags: puzzle.openingTags,
    difficulty: puzzle.difficulty,
    source: puzzle.source,
    isPremium: puzzle.isPremium,
    learning: explanationFor(puzzle),
    attribution: "Puzzle data source: Lichess open database (CC0).",
  };
}

function puzzleFrom(row) {
  return row ? { ...row.data, _id: row.id } : null;
}

function canPlay(owner, puzzle) {
  return Boolean(puzzle && puzzle.moves?.length >= 2 && (
    owner.plan.startsWith("premium_") || (!puzzle.isPremium && !PREMIUM_DIFFICULTIES.has(puzzle.difficulty))
  ));
}

function mergedUsage(rows) {
  const ids = [...new Set(rows.flatMap(({ data }) => Array.isArray(data.puzzleIds) ? data.puzzleIds : []))];
  // Retain usage recorded by older clients, including attempts without preserved puzzle IDs.
  return { puzzleIds: ids, used: Math.max(ids.length, ...rows.map(({ data }) => Number(data.used) || 0)) };
}

function firstSolveTimestamp(rows) {
  const solved = rows.find(({ data }) => data.firstSolvedAt || data.completedAt || data.status === "solved");
  return solved ? solved.data.firstSolvedAt || solved.data.completedAt || solved.updatedAt.toISOString() : null;
}

function solvedPreviously(rows) {
  return Boolean(firstSolveTimestamp(rows));
}

function validPuzzleLine(row) {
  const puzzle = puzzleFrom(row);
  try {
    buildGameAtIndex(puzzle, puzzle.moves.length);
    return true;
  } catch {
    return false;
  }
}

function publicProgress(puzzle, attempt) {
  const start = presentedPosition(puzzle);
  const data = attempt?.data || {};
  const storedIndex = Number(data.currentIndex);
  const index = Number.isInteger(storedIndex) && storedIndex >= start.nextMoveIndex && storedIndex <= puzzle.moves.length
    ? storedIndex
    : start.nextMoveIndex;
  const completed = data.status === "solved";
  const moveIndex = completed ? puzzle.moves.length : index;
  const fen = data.currentFen || buildGameAtIndex(puzzle, moveIndex).fen();
  const lastMove = data.boardLastMove || puzzle.moves[moveIndex - 1] || null;
  return {
    fen, moveIndex, lastMove, completed,
    revision: Number(data.revision || 0),
    hintsUsed: Number(data.hintsUsed || 0),
    learning: completed ? explanationFor(puzzle) : null,
  };
}

function sessionPayload(puzzle, attempt) {
  return { ...publicPuzzle(puzzle), ...publicProgress(puzzle, attempt) };
}

function limitReachedResponse(res, owner, usage, day) {
  return res.status(429).json({
    limitReached: true,
    message: "Daily puzzle limit reached. Come back after midnight UTC or upgrade for a higher limit.",
    upgradeMessage: "Upgrade to increase your daily puzzle limit and unlock premium difficulties.",
    limits: limitPayload(owner, usage, day),
  });
}

router.get("/limits/me", async (req, res) => {
  try {
    const owner = ownerFromRequest(req);
    const day = dateKey();
    const usage = mergedUsage(await readUsage(owner.ownerKey, day));
    res.json({ limits: limitPayload(owner, usage, day) });
  } catch {
    res.status(500).json({ message: "Unable to load puzzle limits." });
  }
});

function groupedAttempts(rows) {
  const groups = new Map();
  for (const row of rows) {
    const id = row.data.puzzleId;
    if (typeof id !== "string") continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
}

router.get("/stats/me", async (req, res) => {
  try {
    const owner = ownerFromRequest(req);
    const day = dateKey();
    const [rows, usageRows] = await Promise.all([readAttempts(owner.ownerKey), readUsage(owner.ownerKey, day)]);
    const attempts = [...groupedAttempts(rows).values()];
    const solved = attempts.filter(solvedPreviously).length;
    const failed = attempts.filter((group) => !solvedPreviously(group)
      && (group[0].data.status === "failed" || group[0].data.mistakeCount > 0)).length;
    res.json({
      stats: {
        solved,
        failed,
        started: attempts.length,
        accuracy: attempts.length ? Math.round((solved / attempts.length) * 100) : 0,
        rating: req.puzzleUser?.puzzleRating || 1200,
        highestRating: req.puzzleUser?.highestPuzzleRating || 1200,
      },
      limits: limitPayload(owner, mergedUsage(usageRows), day),
    });
  } catch {
    res.status(500).json({ message: "Unable to load puzzle stats." });
  }
});

router.get("/history/me", async (req, res) => {
  try {
    const owner = ownerFromRequest(req);
    const groups = [...groupedAttempts(await readAttempts(owner.ownerKey)).values()].slice(0, 20);
    const history = groups.map((rows) => {
      const [{ data, updatedAt }] = rows;
      return {
        puzzleId: data.puzzleId, difficulty: data.difficulty,
        status: solvedPreviously(rows) ? "solved" : data.status,
        hintsUsed: data.hintsUsed, mistakeCount: data.mistakeCount, movesSubmitted: data.movesSubmitted,
        timeSpentMs: data.timeSpentMs, completedAt: data.firstSolvedAt || data.completedAt, updatedAt,
      };
    });
    res.json({ history });
  } catch {
    res.status(500).json({ message: "Unable to load puzzle history." });
  }
});

router.get("/daily", (req, res) => handleNextPuzzle(req, res, true));
router.get("/next", (req, res) => handleNextPuzzle(req, res, false));

async function handleNextPuzzle(req, res, daily) {
  try {
    const difficulty = VALID_DIFFICULTIES.has(req.query.difficulty) ? req.query.difficulty : "beginner";
    const owner = ownerFromRequest(req);
    const premium = owner.plan.startsWith("premium_");
    const theme = !daily && premium ? String(req.query.theme || "").trim().slice(0, 60) : "";
    const limit = PLAN_LIMITS[owner.plan] ?? PLAN_LIMITS.guest;
    const day = dateKey();
    res.set("Cache-Control", "private, no-store");
    const response = await withPuzzleOwner(owner.ownerKey, async (tx) => {
      const usageRows = await readUsage(owner.ownerKey, day, tx);
      const usage = mergedUsage(usageRows);
      const limits = limitPayload(owner, usage, day);
      if (PREMIUM_DIFFICULTIES.has(difficulty) && !premium) return { status: 402, limits };

      const attempts = groupedAttempts(await readAttempts(owner.ownerKey, tx));
      if (!daily && req.query.fresh !== "1") {
        for (const [id, [attempt]] of attempts) {
          const data = attempt.data;
          if (data.difficulty !== difficulty || data.mode === "daily" || !["started", "in_progress", "failed", "solved"].includes(data.status)) continue;
          if (!data.issuedAt && !await wasPreviouslyIssued(tx, owner.ownerKey, id)) continue;
          const previous = puzzleFrom(await readPuzzleDocument(id, tx));
          if (canPlay(owner, previous) && (!theme || previous.themes?.includes(theme))) {
            return { status: 200, puzzle: sessionPayload(previous, attempt), limits };
          }
        }
      }

      const solved = [...attempts.entries()].filter(([, rows]) => solvedPreviously(rows)).map(([id]) => id);
      const row = daily
        ? await selectDailyPuzzle(tx, day, difficulty, PREMIUM_DIFFICULTIES.has(difficulty), validPuzzleLine)
        : await selectTrainingPuzzle(tx, difficulty, theme, premium, usage.puzzleIds, solved, validPuzzleLine);
      const puzzle = puzzleFrom(row);
      if (!canPlay(owner, puzzle)) return { status: 200, puzzle: null, limits };
      const id = puzzle.puzzleId;
      const alreadyUsed = usage.puzzleIds.includes(id);
      // Training at its limit can resume an issued attempt above, but cannot rotate through the pool.
      if (usage.used >= limit && (!daily || !alreadyUsed)) return { status: 429, usage };

      let [attempt] = attempts.get(id) || [];
      if (!alreadyUsed) {
        const next = {
          ownerKey: owner.ownerKey, ownerType: owner.ownerType, user: owner.userId, guestKey: owner.guestKey,
          dateKey: day, used: usage.used + 1, puzzleIds: [...usage.puzzleIds, id], plan: owner.plan, limit,
        };
        if (usageRows.length) await updatePuzzleDocument(tx, usageRows[0], next);
        else await insertPuzzleDocument(tx, "PuzzleDailyUsage", next);
        usage.used = next.used;
      }

      const now = new Date().toISOString();
      const mode = daily ? "daily" : "training";
      if (attempt) {
        const firstSolvedAt = firstSolveTimestamp(attempts.get(id) || []);
        const restarted = !daily && attempt.data.status === "solved" && req.query.fresh === "1";
        const progress = restarted ? resetProgress(puzzle, attempt) : {};
        attempt = await updatePuzzleDocument(tx, attempt, {
          ...progress, mode, issuedAt: attempt.data.issuedAt || now,
          ...(firstSolvedAt ? { firstSolvedAt } : {}),
        });
      } else {
        const position = presentedPosition(puzzle);
        attempt = await insertPuzzleDocument(tx, "PuzzleAttempt", {
          ownerKey: owner.ownerKey, ownerType: owner.ownerType, user: owner.userId,
          puzzle: puzzle._id, puzzleId: id, difficulty, mode, status: "started",
          issuedAt: now, startedAt: now, currentFen: position.fen, currentIndex: position.nextMoveIndex,
          hintsUsed: 0, mistakeCount: 0, revision: 0, movesSubmitted: [],
        });
      }
      return { status: 200, puzzle: sessionPayload(puzzle, attempt), limits: limitPayload(owner, usage, day) };
    });
    if (response.status === 402) {
      return res.status(402).json({
        premiumRequired: true, message: "Advanced and master puzzles are premium training sets.", limits: response.limits,
      });
    }
    if (response.status === 429) return limitReachedResponse(res, owner, response.usage, day);
    return res.json({
      puzzle: response.puzzle, limits: response.limits,
      ...(daily ? { dailyDate: day } : {}),
      ...(!response.puzzle ? { message: "No active puzzles match this selection." } : {}),
    });
  } catch (error) {
    logger.error("Puzzle selection failed:", error.message);
    return res.status(500).json({ message: "Unable to load the next puzzle." });
  }
}

function resetProgress(puzzle, attempt) {
  const start = presentedPosition(puzzle);
  return {
    status: "started", currentFen: start.fen, currentIndex: start.nextMoveIndex,
    boardLastMove: start.initialMove, startedAt: new Date().toISOString(),
    revision: Number(attempt.data.revision || 0) + 1, lastSubmission: null, movesSubmitted: [],
  };
}

async function puzzleAction(req, res, action) {
  try {
    const owner = ownerFromRequest(req);
    const response = await withPuzzleOwner(owner.ownerKey, async (tx) => {
      const puzzle = puzzleFrom(await readPuzzleDocument(req.params.id, tx));
      if (!canPlay(owner, puzzle)) return { status: 404, message: "Puzzle not available." };
      const rows = await readAttempts(owner.ownerKey, tx, puzzle.puzzleId);
      const [attempt] = rows;
      if (!attempt || (!attempt.data.issuedAt && !await wasPreviouslyIssued(tx, owner.ownerKey, puzzle.puzzleId))) {
        return { status: 409, message: "Start the puzzle before playing it." };
      }
      return action({ tx, owner, puzzle, attempt, rows });
    });
    const { status = 200, ...body } = response;
    return res.status(status).json(body);
  } catch (error) {
    logger.error("Puzzle action failed:", error.message);
    return res.status(500).json({ message: "Unable to update this puzzle." });
  }
}

function staleProgress(puzzle, attempt) {
  return { status: 409, message: "Puzzle progress changed. The board has been refreshed.", puzzle: sessionPayload(puzzle, attempt) };
}

function matchesPosition(body, state) {
  return (body?.moveIndex == null || body.moveIndex === "" || Number(body.moveIndex) === state.moveIndex)
    && (body?.revision == null || body.revision === "" || Number(body.revision) === state.revision);
}

router.post("/:id/reset", attemptLimiter, (req, res) => puzzleAction(req, res, async ({ tx, puzzle, attempt, rows }) => {
  const state = publicProgress(puzzle, attempt);
  if (!matchesPosition(req.body, state)) return staleProgress(puzzle, attempt);
  const firstSolvedAt = firstSolveTimestamp(rows);
  const saved = await updatePuzzleDocument(tx, attempt, {
    ...resetProgress(puzzle, attempt),
    ...(firstSolvedAt ? { firstSolvedAt } : {}),
  });
  return { puzzle: sessionPayload(puzzle, saved) };
}));

router.post("/:id/hint", attemptLimiter, validatePuzzleHint, (req, res) => puzzleAction(req, res, async ({ tx, owner, puzzle, attempt }) => {
  const state = publicProgress(puzzle, attempt);
  if (state.completed || !matchesPosition(req.body, state)) return staleProgress(puzzle, attempt);
  const hintsLimit = owner.plan.startsWith("premium_") ? 3 : 1;
  if (state.hintsUsed >= hintsLimit) {
    return { status: 429, message: "No hints left for this puzzle.", hintsUsed: state.hintsUsed, hintsLimit };
  }
  const expected = normalizeUci(puzzle.moves[state.moveIndex]);
  if (!expected) return { status: 400, message: "No hint is available for this move." };
  const hintsUsed = state.hintsUsed + 1;
  await updatePuzzleDocument(tx, attempt, { hintsUsed });
  const from = expected.slice(0, 2);
  const to = expected.slice(2, 4);
  const hint = [
    { level: 1, type: "piece", text: `Move the piece on ${from.toUpperCase()}.`, from },
    { level: 2, type: "target", text: `The target square is ${to.toUpperCase()}.`, to },
    { level: 3, type: "move", text: `The full move is ${expected.toUpperCase()}.`, from, to, move: expected },
  ][hintsUsed - 1];
  return { hint, hintsUsed, hintsLimit };
}));

router.post("/:id/submit", attemptLimiter, validatePuzzleSubmit, (req, res) => puzzleAction(req, res, async ({ tx, owner, puzzle, attempt, rows }) => {
  const state = publicProgress(puzzle, attempt);
  const move = normalizeUci(req.body?.move);
  if (!isValidUci(move)) return { status: 400, correct: false, message: "Submit a valid chess move." };
  const previous = attempt.data.lastSubmission;
  if (previous?.move === move && previous.moveIndex === Number(req.body.moveIndex)
    && (req.body.revision == null || previous.revision === Number(req.body.revision))) {
    return previous.response;
  }
  if (state.completed || !matchesPosition(req.body, state)) return staleProgress(puzzle, attempt);

  const game = new Chess(state.fen);
  if (!applyUci(game, move)) return { status: 400, correct: false, message: "Illegal move. Try another candidate move." };
  const expected = normalizeUci(puzzle.moves[state.moveIndex]);
  const correct = move === expected || (state.moveIndex === 1 && puzzle.moves.length <= 2 && game.isCheckmate());
  let moveIndex = state.moveIndex;
  let opponentMove = "";
  if (correct) {
    moveIndex += 1;
    if (puzzle.moves[moveIndex]) {
      opponentMove = normalizeUci(puzzle.moves[moveIndex]);
      if (!applyUci(game, opponentMove)) throw new Error("Puzzle reply is not legal.");
      moveIndex += 1;
    }
  }

  const completed = correct && moveIndex >= puzzle.moves.length;
  const firstSolve = completed && !solvedPreviously(rows);
  const now = new Date();
  const response = {
    correct, completed, moveIndex, move, opponentMove,
    revision: state.revision + 1,
    fen: correct ? game.fen() : state.fen,
    lastMove: correct ? opponentMove || move : state.lastMove,
    message: completed ? "Puzzle completed." : correct ? "Correct. Continue the tactic line." : "Try again. Look for the forcing move.",
    progress: {
      completedMoves: Math.min(Math.floor(moveIndex / 2), Math.ceil((puzzle.moves.length - 1) / 2)),
      totalPlayerMoves: Math.max(Math.ceil((puzzle.moves.length - 1) / 2), 1),
    },
    learning: completed ? explanationFor(puzzle) : null,
  };

  await incrementPuzzleCounters(tx, puzzle._id, firstSolve);
  if (firstSolve && owner.userId) await rewardPuzzleSolve(tx, owner.userId, Number(puzzle.rating), dateKey(now));
  const firstSolvedAt = firstSolveTimestamp(rows);
  await updatePuzzleDocument(tx, attempt, {
    status: completed ? "solved" : correct ? "in_progress" : "failed",
    currentFen: response.fen, currentIndex: moveIndex, boardLastMove: response.lastMove,
    revision: response.revision, lastMove: move,
    mistakeCount: Number(attempt.data.mistakeCount || 0) + Number(!correct),
    movesSubmitted: [...(Array.isArray(attempt.data.movesSubmitted) ? attempt.data.movesSubmitted : []), move],
    lastSubmission: { move, moveIndex: state.moveIndex, revision: state.revision, response },
    ...(completed ? {
      firstSolvedAt: firstSolvedAt || now.toISOString(),
      completedAt: now.toISOString(),
      timeSpentMs: Math.max(0, now.getTime() - new Date(attempt.data.startedAt || attempt.createdAt).getTime()),
    } : {}),
  });
  return response;
}));

router.get("/", async (req, res) => {
  try {
    const difficulty = VALID_DIFFICULTIES.has(req.query.difficulty) ? req.query.difficulty : null;
    const filter = { isActive: true };
    if (difficulty) filter.difficulty = difficulty;
    if (!ownerFromRequest(req).plan.startsWith("premium_")) {
      filter.isPremium = false;
      if (PREMIUM_DIFFICULTIES.has(difficulty)) return res.json({ puzzles: [] });
      if (!difficulty) filter.difficulty = { $nin: [...PREMIUM_DIFFICULTIES] };
    }
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 50);
    const puzzles = await Puzzle.find(filter).sort({ rating: 1 }).limit(limit);
    res.json({ puzzles: puzzles.map(publicPuzzle) });
  } catch {
    res.status(500).json({ message: "Unable to load puzzles." });
  }
});

export default router;
export { difficultyFromRating as difficultyFromRating };
