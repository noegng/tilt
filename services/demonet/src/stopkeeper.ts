// The demo network's stop keeper. Cranking is permissionless (anyone could do it, the
// program only lets a crank reduce risk); this keeper just saves transactions by
// cranking only when the stop is reached, a take-profit is reached, a trailing stop would
// move, or its 1R activation is reached.

export type KeeperStop = {
  long: boolean;
  triggerUsd: number;
  trailBps: number;
  peakUsd: number;
  /** take-profit price, if any */
  tpUsd?: number | null;
  /** trailing starts at this price (null/absent = already trailing) */
  activateUsd?: number | null;
};

/** Crank 0.2 % before the trigger: harmless (the program re-checks) and the oracle moves between ticks. */
const NEAR = 0.002;
/** A trailing stop is only moved for a meaningful step (0.05 %). */
const STEP = 0.0005;

export function needsCrank(s: KeeperStop, priceUsd: number): boolean {
  const dir = s.long ? 1 : -1;
  // Stop reached (a long's price at or under it, with the margin).
  if (dir * (priceUsd - s.triggerUsd * (1 + dir * NEAR)) <= 0) return true;
  // Take-profit reached.
  if (s.tpUsd && dir * (priceUsd - s.tpUsd * (1 - dir * NEAR)) >= 0) return true;
  if (s.trailBps > 0) {
    if (s.activateUsd) return dir * (priceUsd - s.activateUsd) >= 0;
    const best = s.long ? Math.max(s.peakUsd, priceUsd) : Math.min(s.peakUsd, priceUsd);
    const candidate = best * (1 - (dir * s.trailBps) / 10_000);
    return dir * (candidate - s.triggerUsd * (1 + dir * STEP)) > 0;
  }
  return false;
}

/** A limit order is cranked once the price reached it: a buy at or under, a sell at or above. */
export function orderReached(o: { long: boolean; limitUsd: number }, priceUsd: number): boolean {
  return o.long ? priceUsd <= o.limitUsd : priceUsd >= o.limitUsd;
}
