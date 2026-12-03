// The demo network's stop keeper. Cranking is permissionless (anyone could do it, the
// program only lets a crank reduce risk); this keeper just saves transactions by
// cranking only when the stop is reached or a trailing stop would move.

export type KeeperStop = { long: boolean; triggerUsd: number; trailBps: number; peakUsd: number };

/** Crank 0.2 % before the trigger: harmless (the program re-checks) and the oracle moves between ticks. */
const NEAR = 0.002;
/** A trailing stop is only moved for a meaningful step (0.05 %). */
const STEP = 0.0005;

export function needsCrank(s: KeeperStop, priceUsd: number): boolean {
  if (s.long) {
    if (priceUsd <= s.triggerUsd * (1 + NEAR)) return true;
    if (s.trailBps > 0) {
      const best = Math.max(s.peakUsd, priceUsd);
      return best * (1 - s.trailBps / 10_000) > s.triggerUsd * (1 + STEP);
    }
    return false;
  }
  if (priceUsd >= s.triggerUsd * (1 - NEAR)) return true;
  if (s.trailBps > 0) {
    const best = Math.min(s.peakUsd, priceUsd);
    return best * (1 + s.trailBps / 10_000) < s.triggerUsd * (1 - STEP);
  }
  return false;
}
