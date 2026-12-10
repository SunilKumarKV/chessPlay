import { randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/prisma";
import { computeRating, expectedScore } from "../utils/elo";

export type Outcome = "white" | "black" | "draw";
export type GameMove = {
  from: string;
  to: string;
  piece: string;
  promotion?: string;
  timestamp?: string;
};

type GameData = {
  whitePlayer?: string | null;
  blackPlayer?: string | null;
  result: string;
  moves?: Prisma.JsonArray;
  roomId?: string;
};

type RatingData = {
  rating?: number;
  gamesPlayed?: number;
  gamesWon?: number;
  gamesLost?: number;
  gamesDrawn?: number;
};

export function createHistoryGame(data: Prisma.InputJsonObject) {
  return prisma.documentRecord.create({
    data: { collection: "Game", data: { result: "ongoing", moves: [], startTime: new Date().toISOString(), ...data } },
  });
}

export async function createLiveRoom(data: Prisma.InputJsonObject) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const roomId = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
    try {
      const game = await createHistoryGame({ ...data, roomId, type: "multiplayer" });
      return { gameId: game.id, roomId };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    }
  }
  throw new Error("Unable to allocate a room code");
}

export async function seatPlayer(gameId: string, color: "w" | "b", userId: string, live?: Prisma.InputJsonObject) {
  return prisma.$transaction(async (tx) => {
    const data = await lockGame(tx, gameId);
    if (!data || data.result !== "ongoing") return false;
    const side = color === "w" ? "whitePlayer" : "blackPlayer";
    if (data[side]) return false;
    await tx.documentRecord.update({ where: { id: gameId }, data: { data: { ...data, [side]: userId, ...(live ? { live } : {}) } } });
    return true;
  });
}

async function lockGame(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ data: GameData }[]>`
    SELECT data FROM document_records WHERE id = ${id} AND collection = 'Game' FOR UPDATE
  `;
  return row?.data;
}

async function applyOnlineStats(tx: Prisma.TransactionClient, data: GameData, result: Outcome) {
  const { whitePlayer, blackPlayer } = data;
  if (!whitePlayer || !blackPlayer || whitePlayer === blackPlayer) return;
  const rows = await tx.$queryRaw<{ id: string; data: Prisma.JsonObject & RatingData }[]>`
    SELECT id, data FROM document_records
      WHERE collection = 'User' AND id IN (${whitePlayer}, ${blackPlayer})
      ORDER BY id FOR UPDATE
  `;
  if (rows.length !== 2) return;
  const white = rows.find((row) => row.id === whitePlayer)!;
  const black = rows.find((row) => row.id === blackPlayer)!;
  const whiteScore = result === "draw" ? 0.5 : Number(result === "white");

  for (const [player, opponent, score] of [[white, black, whiteScore], [black, white, 1 - whiteScore]] as const) {
    const rating = player.data.rating ?? 1200;
    const counter = score === 1 ? "gamesWon" : score === 0 ? "gamesLost" : "gamesDrawn";
    await tx.documentRecord.update({
      where: { id: player.id },
      data: { data: {
        ...player.data,
        rating: computeRating(rating, expectedScore(rating, opponent.data.rating ?? 1200), score),
        gamesPlayed: (player.data.gamesPlayed ?? 0) + 1,
        [counter]: (player.data[counter] ?? 0) + 1,
      } },
    });
  }
}

export async function saveOnlineGame(
  gameId: string,
  move?: GameMove,
  finish?: { result: Outcome; status: string },
  live?: Prisma.InputJsonObject,
) {
  return prisma.$transaction(async (tx) => {
    const data = await lockGame(tx, gameId);
    if (!data || data.result !== "ongoing" || !data.whitePlayer || !data.blackPlayer) return false;
    const moves = move ? [...(data.moves ?? []), move] : (data.moves ?? []);
    const finalFields = finish ? {
      ...finish,
      winner: finish.result === "white" ? data.whitePlayer : finish.result === "black" ? data.blackPlayer : null,
      endTime: new Date().toISOString(),
    } : {};
    await tx.documentRecord.update({ where: { id: gameId }, data: { data: { ...data, moves, ...finalFields, ...(live ? { live } : {}) } } });
    if (finish) await applyOnlineStats(tx, data, finish.result);
    return true;
  });
}

export async function updateLiveRoom(gameId: string, live: Prisma.InputJsonObject, closeWaiting = false) {
  return prisma.$transaction(async (tx) => {
    const data = await lockGame(tx, gameId);
    if (!data || data.result !== "ongoing" || (closeWaiting && data.blackPlayer)) return false;
    await tx.documentRecord.update({
      where: { id: gameId },
      data: { data: { ...data, live, ...(closeWaiting ? { result: "cancelled" } : {}) } },
    });
    return true;
  });
}

export function loadLiveRooms(roomId?: string) {
  return prisma.documentRecord.findMany({
    where: {
      collection: "Game",
      AND: [
        { data: { path: ["live"], not: Prisma.AnyNull } },
        roomId
          ? { data: { path: ["roomId"], equals: roomId } }
          : { data: { path: ["result"], equals: "ongoing" } },
      ],
    },
    orderBy: { createdAt: "desc" },
    ...(roomId ? { take: 1 } : {}),
  });
}

const players = {
  whitePlayer: { select: { id: true, mongoUserId: true, username: true } },
  blackPlayer: { select: { id: true, mongoUserId: true, username: true } },
} satisfies Prisma.GameInclude;
type RelationalGame = Prisma.GameGetPayload<{ include: typeof players }>;
type DocumentGame = { id: string; data: Prisma.JsonValue; createdAt: Date; updatedAt: Date };
type GameRow = { document: DocumentGame } | { relational: RelationalGame };

export function playerId(player: unknown): string | null {
  if (typeof player === "string") return player;
  if (player && typeof player === "object") {
    const id = "_id" in player ? player._id : "id" in player ? player.id : null;
    return typeof id === "string" ? id : null;
  }
  return null;
}

function resultName(result: unknown) {
  const value = String(result || "").toLowerCase();
  if (value === "white_win") return "white";
  if (value === "black_win") return "black";
  return value;
}

function asObject(data: Prisma.JsonValue): Prisma.JsonObject {
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function playersFor(row: GameRow) {
  if ("document" in row) {
    const data = asObject(row.document.data);
    return [playerId(data.whitePlayer), playerId(data.blackPlayer)] as const;
  }
  const { whitePlayer, blackPlayer, whitePlayerId, blackPlayerId } = row.relational;
  return [whitePlayer?.mongoUserId || whitePlayerId, blackPlayer?.mongoUserId || blackPlayerId] as const;
}

function gameTime(row: GameRow) {
  if ("document" in row) {
    const data = asObject(row.document.data);
    return Date.parse(String(data.endTime || data.startTime || row.document.createdAt)) || 0;
  }
  const game = row.relational;
  return (game.endedAt || game.startedAt || game.createdAt).getTime();
}

function historyEntry(row: GameRow, names: Map<string, string>) {
  const [whitePlayerId, blackPlayerId] = playersFor(row);
  const game = "relational" in row ? row.relational : null;
  const document = "document" in row ? row.document : null;
  const data = document ? asObject(document.data) : {};
  const id = document?.id || game!.id;
  const result = resultName(document ? data.result : game!.result);
  const participant = (userId: string | null, username?: string) => userId
    ? { id: userId, _id: userId, username: names.get(userId) || username || "ChessPlay player" }
    : null;
  const white = participant(whitePlayerId, game?.whitePlayer?.username);
  const black = participant(blackPlayerId, game?.blackPlayer?.username);
  const winner = result === "white" ? white : result === "black" ? black : null;
  const startTime = data.startTime || game?.startedAt || document?.createdAt || game?.createdAt;
  const endTime = data.endTime || game?.endedAt || document?.updatedAt || game?.updatedAt;
  return {
    id, _id: id, result, winner, whitePlayer: white, blackPlayer: black, whitePlayerId, blackPlayerId,
    status: data.status || game?.status || (result === "ongoing" ? "ACTIVE" : "COMPLETED"),
    startTime, endTime, startedAt: startTime, endedAt: endTime,
    moves: Array.isArray(data.moves ?? game?.moves) ? (data.moves ?? game?.moves) : [],
    pgn: data.pgn ?? game?.pgn ?? null,
    fen: data.fen ?? game?.fen ?? null,
    roomId: data.roomId,
    timeControl: data.timeControl ?? game?.timeControl ?? null,
    type: data.type || (game && whitePlayerId && blackPlayerId ? "multiplayer" : undefined),
    aiOpponent: data.aiOpponent ?? Boolean(game && (!whitePlayerId || !blackPlayerId)),
    aiDifficulty: data.aiDifficulty,
  };
}

async function getNames(rows: GameRow[]) {
  const ids = [...new Set(rows.flatMap((row) => [...playersFor(row)]).filter((id): id is string => Boolean(id)))];
  const users = await prisma.documentRecord.findMany({ where: { collection: "User", id: { in: ids } } });
  return new Map(users.map(({ id, data }) => [id, String(asObject(data).username || "ChessPlay player")]));
}

export async function listGameHistory(userId: string, skip: number, limit: number) {
  const [documents, relational] = await Promise.all([
    prisma.documentRecord.findMany({
      where: {
        collection: "Game",
        OR: ["whitePlayer", "blackPlayer"].flatMap((side) => [
          { data: { path: [side], equals: userId } },
          { data: { path: [side, "_id"], equals: userId } },
          { data: { path: [side, "id"], equals: userId } },
        ]),
      },
    }),
    prisma.game.findMany({
      where: {
        result: { not: null },
        OR: [
          { whitePlayerId: userId }, { blackPlayerId: userId },
          { whitePlayer: { mongoUserId: userId } }, { blackPlayer: { mongoUserId: userId } },
        ],
      },
      include: players,
    }),
  ]);
  const completed = documents.filter(({ data }) => {
    return ["white", "black", "draw", "abandoned"].includes(resultName(asObject(data).result));
  });
  const ids = new Set(completed.map(({ id }) => id));
  const rows: GameRow[] = [
    ...completed.map((document) => ({ document })),
    ...relational.filter((game) => !ids.has(game.id) && !ids.has(game.mongoGameId))
      .map((game) => ({ relational: game })),
  ];
  rows.sort((a, b) => gameTime(b) - gameTime(a));
  const page = rows.slice(skip, skip + limit);
  const names = await getNames(page);
  return { total: rows.length, games: page.map((row) => historyEntry(row, names)) };
}

export async function readHistoryGame(id: string) {
  const document = await prisma.documentRecord.findUnique({ where: { id, collection: "Game" } });
  const relational = document ? null : await prisma.game.findFirst({
    where: { OR: [{ id }, { mongoGameId: id }] },
    include: players,
  });
  const row = document ? { document } : relational ? { relational } : null;
  return row ? historyEntry(row, await getNames([row])) : null;
}
