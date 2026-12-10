import { useEffect, useState } from "react";

export function useMatchClock(clock, serverNow) {
  const [sample, setSample] = useState(null);
  const activeColor = clock?.activeColor;

  useEffect(() => {
    if (!activeColor || !serverNow) return undefined;
    const receivedAt = performance.now();
    const tick = () => setSample({ serverNow, now: serverNow + performance.now() - receivedAt });
    tick();
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  }, [activeColor, serverNow]);

  const now = serverNow && sample?.serverNow === serverNow ? sample.now : serverNow ?? clock?.runningSince ?? 0;
  const remainingSeconds = (color) => {
    const remaining = clock?.remainingMs[color];
    if (remaining == null) return null;
    const elapsed = color === activeColor && clock.runningSince !== null ? Math.max(0, now - clock.runningSince) : 0;
    return Math.max(0, remaining - elapsed) / 1000;
  };

  return { w: remainingSeconds("w"), b: remainingSeconds("b") };
}
