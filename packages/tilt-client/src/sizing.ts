// Position size from the risk, the way a leveraged trader sizes: the stop is where the
// market says, the size is what makes a stop-out cost what you accept to lose.

export type Sized = {
  /** base units */
  size: number;
  notionalUsd: number;
  /** loss if the stop is hit, fees both ways included */
  riskUsd: number;
  cappedBy: "budget" | "leverage" | null;
};

export function sizeFromRisk(o: {
  riskUsd: number;
  entryUsd: number;
  stopUsd: number;
  /** taker fee rate, paid on entry and on exit */
  feeRate: number;
  /** what is left of today's loss limit */
  budgetUsd?: number;
  /** largest notional the mandate's leverage allows for this order */
  maxNotionalUsd?: number;
}): Sized {
  const perUnit = Math.abs(o.entryUsd - o.stopUsd) + 2 * o.feeRate * o.entryUsd;
  if (!(o.entryUsd > 0) || Math.abs(o.entryUsd - o.stopUsd) <= 0 || !(o.riskUsd > 0)) {
    return { size: 0, notionalUsd: 0, riskUsd: 0, cappedBy: null };
  }
  let risk = o.riskUsd;
  let cappedBy: Sized["cappedBy"] = null;
  if (o.budgetUsd !== undefined && risk > o.budgetUsd) {
    risk = Math.max(0, o.budgetUsd);
    cappedBy = "budget";
  }
  let size = risk / perUnit;
  if (o.maxNotionalUsd !== undefined && size * o.entryUsd > o.maxNotionalUsd) {
    size = Math.max(0, o.maxNotionalUsd) / o.entryUsd;
    cappedBy = "leverage";
  }
  return { size, notionalUsd: size * o.entryUsd, riskUsd: size * perUnit, cappedBy };
}

/** What can still be lost today before the mandate locks the day (program's rule). */
export function dayBudget(o: { baseUsd: number; equityUsd: number; maxDailyLossBps: number }): number {
  if (!(o.baseUsd > 0)) return 0;
  return Math.max(0, (o.baseUsd * o.maxDailyLossBps) / 10_000 - (o.baseUsd - o.equityUsd));
}

/**
 * Share of past moments (1 min candles) after which the price went `distFrac` against the
 * position within `horizonMin` minutes. Null under 2 hours of history.
 */
export function noiseRate(
  candles: readonly { t: number; h: number; l: number; c: number }[],
  o: { long: boolean; distFrac: number; horizonMin: number },
): { rate: number; hours: number } | null {
  const n = candles.length - o.horizonMin;
  if (n < 60) return null;
  let hit = 0;
  for (let i = 0; i < n; i++) {
    const ref = candles[i].c;
    const level = o.long ? ref * (1 - o.distFrac) : ref * (1 + o.distFrac);
    for (let j = i + 1; j <= i + o.horizonMin; j++) {
      if (o.long ? candles[j].l <= level : candles[j].h >= level) {
        hit++;
        break;
      }
    }
  }
  return { rate: hit / n, hours: (candles[candles.length - 1].t - candles[0].t) / 3600 };
}

/** R = the distance from entry to stop: the unit a trader counts gains and targets in. */
export type RBase = { entryUsd: number; stopUsd: number };

/** The price `k` R in profit (k = 1: the trailing activation; 2: a 2R take-profit). */
export function atR(b: RBase, k: number): number {
  // Long (stop below): entry + k·R; short (stop above): entry − k·R. Both are entry + k·(entry − stop).
  return b.entryUsd + k * (b.entryUsd - b.stopUsd);
}

/** Where `priceUsd` stands in R (positive = profit). 0 without a stop distance. */
export function rMultiple(b: RBase, priceUsd: number): number {
  const r = Math.abs(b.entryUsd - b.stopUsd);
  if (r === 0) return 0;
  const long = b.stopUsd < b.entryUsd;
  return ((priceUsd - b.entryUsd) / r) * (long ? 1 : -1);
}

// ---- leverage after the fill ----
// The program measures leverage = Σ|position value| / equity AFTER the fill, when the fee and the cost of
// crossing the book are already gone. `costRate` = that loss as a fraction of the order's notional.

/** Leverage (x, not x100) once the order is filled and its costs are paid. */
export function leverageAfter(o: { notionalAfterUsd: number; equityUsd: number; orderNotionalUsd: number; costRate: number }): number {
  const equityAfter = o.equityUsd - o.orderNotionalUsd * o.costRate;
  return equityAfter > 0 ? o.notionalAfterUsd / equityAfter : Infinity;
}

/** Order notional so that `multiple` × equity holds after the fill: N = k·E / (1 + k·c), a hair under. */
export function notionalForMultiple(o: { multiple: number; equityUsd: number; costRate: number }): number {
  if (o.multiple <= 0 || o.equityUsd <= 0) return 0;
  return ((o.multiple * o.equityUsd) / (1 + o.multiple * Math.max(0, o.costRate))) * 0.998;
}

/** The cost rate implied by the program's simulated leverage; null when the reading makes no sense. */
export function observedCostRate(o: { notionalAfterUsd: number; equityUsd: number; orderNotionalUsd: number; programLevX100: number }): number | null {
  if (o.programLevX100 <= 0 || o.orderNotionalUsd <= 0 || o.notionalAfterUsd <= 0) return null;
  const equityAfter = o.notionalAfterUsd / (o.programLevX100 / 100);
  const c = (o.equityUsd - equityAfter) / o.orderNotionalUsd;
  return c >= 0 && c < 0.05 ? c : null;
}
