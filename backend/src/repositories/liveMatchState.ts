import type { Prisma } from "@prisma/client";
import type { MatchClock } from "../liveMatchClock";

type Player = { userId: string | null; name: string; reconnectBy?: number | null };

type MatchState = {
  players: { w: Player; b: Player };
  clock: MatchClock;
  [key: string]: unknown;
};

export function snapshotRoom(room: MatchState): Prisma.InputJsonObject {
  const players = Object.fromEntries(Object.entries(room.players).map(([color, player]) => [
    color, { userId: player.userId, name: player.name, reconnectBy: player.reconnectBy ?? null },
  ]));
  // Connection state belongs to the process. The board and absolute clock are portable.
  return {
    board: room.board,
    turn: room.turn,
    enPassant: room.enPassant,
    castling: room.castling,
    status: room.status,
    halfmoveClock: room.halfmoveClock,
    positionHistory: room.positionHistory,
    moveHistory: room.moveHistory,
    capturedW: room.capturedW,
    capturedB: room.capturedB,
    matchmaking: room.matchmaking ?? null,
    winnerColor: room.winnerColor ?? null,
    clock: room.clock,
    players,
  } as Prisma.InputJsonObject;
}
