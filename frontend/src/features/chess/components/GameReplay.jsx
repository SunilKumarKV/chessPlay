import { useMemo, useState } from "react";
import Board from "./Board";
import GoldButton from "../../../components/GoldButton";
import { Chess } from "chess.js";

function parseSquare(square) {
  const file = square?.[0];
  const rank = Number(square?.[1]);
  const col = file ? file.charCodeAt(0) - 97 : 0;
  const row = Number.isFinite(rank) ? 8 - rank : 7;
  return [row, col];
}

export default function GameReplay({ game, onClose }) {
  const [currentStep, setCurrentStep] = useState(0);

  const { positions, moves } = useMemo(() => {
    const engine = new Chess();
    const toBoard = () => engine.board().map((row) => row.map((piece) => (
      piece ? piece.color + piece.type.toUpperCase() : null
    )));
    let storedMoves = game.moves || [];
    if (!storedMoves.length && game.pgn) {
      try {
        const pgn = new Chess();
        pgn.loadPgn(game.pgn);
        storedMoves = pgn.history({ verbose: true });
        if (storedMoves.length) engine.load(storedMoves[0].before);
      } catch {
        storedMoves = [];
      }
    }
    const boards = [toBoard()];
    const played = [];
    const squareName = (square) => Array.isArray(square)
      ? `${String.fromCharCode(97 + square[1])}${8 - square[0]}`
      : square;

    for (const move of storedMoves) {
      if (!move) break;
      try {
        const from = squareName(move.from);
        const to = squareName(move.to);
        const isPromotion = Boolean(from) && engine.get(from)?.type === "p" && /[18]$/.test(to);
        const legacyPromotion = /^[wb][qrbn]$/i.test(move.piece) ? move.piece[1] : "q";
        const step = typeof move === "string" ? engine.move(move) : engine.move({
          from, to, promotion: isPromotion ? String(move.promotion || legacyPromotion).toLowerCase() : undefined,
        });
        played.push({ ...step, piece: step.color + step.piece.toUpperCase() });
        boards.push(toBoard());
      } catch {
        break;
      }
    }
    return { positions: boards, moves: played };
  }, [game.moves, game.pgn]);

  const step = Math.min(currentStep, moves.length);
  const currentBoard = positions[step];
  const lastMove = moves[step - 1];

  const isLastMove = (row, col) => {
    if (!lastMove) return false;
    const from = parseSquare(lastMove.from);
    const to = parseSquare(lastMove.to);
    return (
      (from[0] === row && from[1] === col) || (to[0] === row && to[1] === col)
    );
  };

  const resultLabel = (() => {
    if (game.result === "draw") return "Draw";
    if (game.winner?.username) return `${game.winner.username} won`;
    if (game.result === "white") return "White won";
    if (game.result === "black") return "Black won";
    return "Completed";
  })();

  return (
    <div
      className="min-h-screen flex flex-col items-center justify-start p-5"
      style={{
        background:
          "linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%)",
        color: "#e8dcc8",
        fontFamily: "'Crimson Text', Georgia, serif",
      }}
    >
      <div className="w-full max-w-6xl mb-4 flex flex-col sm:flex-row justify-between gap-3">
        <div>
          <h1 className="text-3xl font-black tracking-widest">Replay Game</h1>
          <p className="text-sm opacity-70 mt-2">
            {resultLabel} • {moves.length} moves •{" "}
            {new Date(game.endTime).toLocaleString()}
          </p>
        </div>
        <div className="flex gap-2">
          <GoldButton onClick={onClose}>← Back to History</GoldButton>
        </div>
      </div>

      <div className="w-full max-w-6xl grid gap-4 xl:grid-cols-[minmax(520px,1fr)_320px]">
        <div className="rounded-3xl bg-white/5 border border-white/10 p-4">
          <div className="mb-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-white/5 p-3">
              <div className="text-xs uppercase opacity-60">Step</div>
              <div className="mt-2 text-2xl font-semibold">{step}</div>
            </div>
            <div className="rounded-2xl bg-white/5 p-3">
              <div className="text-xs uppercase opacity-60">Total moves</div>
              <div className="mt-2 text-2xl font-semibold">
                {moves.length}
              </div>
            </div>
          </div>

          <Board
            board={currentBoard}
            flipped={false}
            isSelected={() => false}
            isLegalDest={() => false}
            isLastMove={isLastMove}
            onSquareClick={() => null}
          />

          <div className="mt-4 flex flex-wrap gap-3 justify-center">
            <GoldButton onClick={() => setCurrentStep(0)}>First</GoldButton>
            <GoldButton
              onClick={() => setCurrentStep((s) => Math.max(0, s - 1))}
              disabled={step === 0}
            >
              Prev
            </GoldButton>
            <GoldButton
              onClick={() =>
                setCurrentStep((s) => Math.min(moves.length, s + 1))
              }
              disabled={step === moves.length}
            >
              Next
            </GoldButton>
            <GoldButton onClick={() => setCurrentStep(moves.length)}>
              Last
            </GoldButton>
          </div>
        </div>

        <div className="rounded-3xl bg-white/5 border border-white/10 p-4 overflow-hidden">
          <h2 className="text-xl font-semibold mb-3">Move List</h2>
          <div className="space-y-2 max-h-[56vh] overflow-y-auto">
            {moves.map((move, index) => {
              const label = `${index + 1}. ${move.piece ?? "?"} ${move.from} → ${move.to}`;
              const active = index + 1 === step;
              return (
                <button
                  key={`${move.from}-${move.to}-${index}`}
                  className={`w-full text-left rounded-2xl px-3 py-2 transition ${
                    active
                      ? "bg-yellow-400/20 text-white"
                      : "bg-white/5 text-white/80 hover:bg-white/10"
                  }`}
                  onClick={() => setCurrentStep(index + 1)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
