export type Color = "w" | "b";

const controls = [
  [60_000, 0], [120_000, 1_000], [180_000, 0], [300_000, 3_000],
  [600_000, 0], [600_000, 5_000], [1_800_000, 0], [null, 0],
] as const;

export type MatchClock = {
  remainingMs: Record<Color, number | null>;
  incrementMs: number;
  activeColor: Color | null;
  runningSince: number | null;
};

export function createMatchClock(index: unknown, now: number | null = null): MatchClock {
  const [initial, increment] = controls[Number.isInteger(index) ? Number(index) : 7] ?? controls[7];
  return {
    remainingMs: { w: initial, b: initial },
    incrementMs: increment,
    activeColor: initial !== null && now !== null ? "w" : null,
    runningSince: initial !== null ? now : null,
  };
}

export function clockDeadline(clock: MatchClock) {
  if (clock.activeColor === null || clock.runningSince === null) return null;
  const remaining = clock.remainingMs[clock.activeColor];
  return remaining === null ? null : clock.runningSince + remaining;
}

export function startMatchClock(clock: MatchClock, now: number): MatchClock {
  if (clock.remainingMs.w === null || clock.runningSince !== null) return clock;
  return { ...clock, activeColor: "w", runningSince: now };
}

export function updateMatchClock(clock: MatchClock, now: number, nextTurn: Color | null): MatchClock {
  const deadline = clockDeadline(clock);
  if (deadline === null || clock.activeColor === null) return clock;
  const remaining = Math.max(0, deadline - now);
  return {
    ...clock,
    remainingMs: {
      ...clock.remainingMs,
      [clock.activeColor]: remaining + (nextTurn !== null ? clock.incrementMs : 0),
    },
    activeColor: nextTurn,
    runningSince: nextTurn !== null ? now : null,
  };
}
