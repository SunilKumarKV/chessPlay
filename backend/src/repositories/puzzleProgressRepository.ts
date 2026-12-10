import type { Prisma } from "@prisma/client";
import { prisma } from "../config/prisma";

export type PuzzleTransaction = Prisma.TransactionClient;
export type PuzzleDocument = {
  id: string;
  data: Prisma.JsonObject;
  createdAt: Date;
  updatedAt: Date;
};

export function withPuzzleOwner<T>(ownerKey: string, action: (tx: PuzzleTransaction) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    // Every state change for an owner goes through this lock, even across processes.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('chessplay:puzzle-owner'), hashtext(${ownerKey}))`;
    return action(tx);
  });
}

export function readPuzzleDocument(id: string, tx: PuzzleTransaction) {
  return tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records
    WHERE collection = 'Puzzle' AND (id = ${id} OR data->>'puzzleId' = ${id})
      AND data->>'isActive' = 'true'
    ORDER BY (id = ${id}) DESC, id LIMIT 1
  `.then(([row]) => row);
}

export function selectTrainingPuzzle(
  tx: PuzzleTransaction, difficulty: string, theme: string, premium: boolean, seen: string[], solved: string[],
  isUsable: (row: PuzzleDocument) => boolean,
) {
  return tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records
    WHERE collection = 'Puzzle' AND data->>'isActive' = 'true'
      AND data->>'difficulty' = ${difficulty}
      AND data->'moves'->>1 IS NOT NULL
      AND (${premium} OR COALESCE(data->>'isPremium', 'false') = 'false')
      AND (${theme} = '' OR data->'themes' ? ${theme})
    ORDER BY
      (data->>'puzzleId' = ANY(${seen}::text[])),
      (data->>'puzzleId' = ANY(${solved}::text[])),
      random()
    LIMIT 16
  `.then((rows) => rows.find(isUsable));
}

export async function selectDailyPuzzle(
  tx: PuzzleTransaction, day: string, difficulty: string, premium: boolean, isUsable: (row: PuzzleDocument) => boolean,
) {
  const id = `daily-puzzle:${day}:${difficulty}`;
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('chessplay:daily-puzzle'), hashtext(${id}))`;
  const selected = await tx.documentRecord.findUnique({ where: { id } });
  if (selected) {
    const puzzleId = (selected.data as Prisma.JsonObject).puzzle;
    return typeof puzzleId === "string" ? readPuzzleDocument(puzzleId, tx) : undefined;
  }

  const candidates = await tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records
    WHERE collection = 'Puzzle' AND data->>'isActive' = 'true'
      AND data->>'difficulty' = ${difficulty}
      AND data->'moves'->>1 IS NOT NULL
      AND (${premium} OR COALESCE(data->>'isPremium', 'false') = 'false')
    ORDER BY md5(${day} || ':' || id), id LIMIT 16
  `;
  const puzzle = candidates.find(isUsable);
  if (puzzle) {
    await tx.documentRecord.create({ data: {
      id, collection: "PuzzleDailySelection", data: { day, difficulty, puzzle: puzzle.id },
    } });
  }
  return puzzle;
}

export function readAttempts(ownerKey: string, tx: PuzzleTransaction = prisma, puzzleId = "") {
  return tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records
    WHERE collection = 'PuzzleAttempt' AND data->>'ownerKey' = ${ownerKey}
      AND (${puzzleId} = '' OR data->>'puzzleId' = ${puzzleId})
    ORDER BY "updatedAt" DESC, id
  `;
}

export function readUsage(ownerKey: string, day: string, tx: PuzzleTransaction = prisma) {
  return tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records
    WHERE collection = 'PuzzleDailyUsage' AND data->>'ownerKey' = ${ownerKey}
      AND data->>'dateKey' = ${day}
    ORDER BY "updatedAt" DESC, id
  `;
}

export function wasPreviouslyIssued(tx: PuzzleTransaction, ownerKey: string, puzzleId: string) {
  return tx.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM document_records WHERE collection = 'PuzzleDailyUsage'
        AND data->>'ownerKey' = ${ownerKey} AND data->'puzzleIds' ? ${puzzleId}
    ) AS found
  `.then(([row]) => row.found);
}

export function insertPuzzleDocument(tx: PuzzleTransaction, collection: string, data: Prisma.InputJsonObject) {
  return tx.documentRecord.create({ data: { collection, data } });
}

export function updatePuzzleDocument(tx: PuzzleTransaction, row: PuzzleDocument, patch: Prisma.InputJsonObject) {
  return tx.documentRecord.update({ where: { id: row.id }, data: { data: { ...row.data, ...patch } } });
}

export async function incrementPuzzleCounters(tx: PuzzleTransaction, puzzleId: string, firstSolve: boolean) {
  // Keep catalog updates and counter increments on the same row lock.
  const [row] = await tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records WHERE collection = 'Puzzle' AND id = ${puzzleId} FOR UPDATE
  `;
  if (!row) throw new Error("Puzzle removed during submission");
  await updatePuzzleDocument(tx, row, {
    attempts: Number(row.data.attempts || 0) + 1,
    solves: Number(row.data.solves || 0) + Number(firstSolve),
  });
}

export async function rewardPuzzleSolve(tx: PuzzleTransaction, userId: string, rating: number, today: string) {
  const [row] = await tx.$queryRaw<PuzzleDocument[]>`
    SELECT id, data, "createdAt", "updatedAt"
    FROM document_records WHERE collection = 'User' AND id = ${userId} FOR UPDATE
  `;
  if (!row || row.data.deletedAt || row.data.isBanned) throw new Error("Puzzle account unavailable");
  const user = row.data;
  const yesterday = new Date(Date.parse(today + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  const streak = user.puzzleLastSolvedDate === today
    ? Number(user.puzzleStreak || 1)
    : user.puzzleLastSolvedDate === yesterday ? Number(user.puzzleStreak || 0) + 1 : 1;
  const solved = Number(user.puzzlesSolved || 0) + 1;
  const xp = Number(user.puzzleXp || 0) + Math.max(10, Math.round((rating || 1000) / 100));
  const badges = user.badges && typeof user.badges === "object" && !Array.isArray(user.badges) ? user.badges : null;
  const earned = Array.isArray(user.badges) ? user.badges : Array.isArray(badges?.earned) ? badges.earned : [];
  const updatedBadges = [...new Set([
    ...earned, "puzzle-learner", ...(streak >= 3 ? ["puzzle-streak-3"] : []), ...(xp >= 500 ? ["tactics-500xp"] : []),
  ])];
  await updatePuzzleDocument(tx, row, {
    puzzlesSolved: solved,
    puzzleRating: rating || 1200,
    highestPuzzleRating: Math.max(Number(user.highestPuzzleRating || 1200), rating || 1200),
    puzzleXp: xp,
    puzzleStreak: streak,
    puzzleLastSolvedDate: today,
    badges: badges ? { ...badges, earned: updatedBadges } : updatedBadges,
  });
}
