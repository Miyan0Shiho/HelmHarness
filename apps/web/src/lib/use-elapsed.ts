import { useEffect, useState } from 'react';

/**
 * Tracks elapsed milliseconds since `startedAt` with a calm 1-second tick.
 * Mounts zero timers when `active` is false or `startedAt` is null.
 */
export function useElapsedMs(startedAt: number | null, active: boolean): number | null {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!active || startedAt === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active, startedAt]);

  if (!active || startedAt === null) return null;
  return Math.max(0, now - startedAt);
}
