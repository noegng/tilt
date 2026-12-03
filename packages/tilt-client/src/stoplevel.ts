// Where the app puts a stop when you open a position. Three rules:
//  1. volatility: 1.5 × the 15-min ATR away from the price (a calm market gets a tight
//     stop, a nervous one a wider stop, so noise does not take you out);
//  2. liquidation clusters: price often runs to other traders' liquidations on your side,
//     sweeps them, then turns; if a big cluster sits around the volatility stop, the stop
//     goes beyond its far edge (like a stop beyond a support level);
//  3. the mandate: never further than the price at which the day would lock (it wins).
// The stop then trails at the same distance. The program enforces 3 and "trail only
// towards the price"; 1 and 2 are the app's suggestion, and the trader can move it.
import { StopReason } from "./codec.ts";

export type Candle = { t: number; o: number; h: number; l: number; c: number };
export type LiqPoint = { long: boolean; valueUsd: number; liqUsd: number };
export type SuggestedStop = {
  priceUsd: number;
  reason: StopReason;
  trailBps: number;
  /** 15-min ATR used, if any */
  atrUsd: number | null;
  /** distance to the price in ATRs: under 1, ordinary noise can reach the stop */
  atrMultiple: number | null;
  /** the cluster the stop sits beyond, if any */
  cluster: { liqUsd: number; valueUsd: number } | null;
  /** a cluster the stop should sit beyond, but the mandate's limit is closer: a smaller size would allow it */
  clusterBeyondMandate: { liqUsd: number; valueUsd: number } | null;
};

const ATR_BARS = 14;
const ATR_MULT = 1.5;
const MIN_DIST = 0.003;
const MAX_DIST = 0.15;
const CLUSTER_STEP = 0.0025;
const CLUSTER_SHARE = 0.2;
const CLUSTER_BUFFER = 0.0015;

/** Average true range of the last 14 15-min bars built from 1 min candles; null under 5 bars. */
export function atr15(candles: readonly Candle[]): number | null {
  const bars: Candle[] = [];
  for (const k of candles) {
    const t = Math.floor(k.t / 900) * 900;
    const b = bars.at(-1);
    if (b && b.t === t) {
      b.h = Math.max(b.h, k.h);
      b.l = Math.min(b.l, k.l);
      b.c = k.c;
    } else bars.push({ ...k, t });
  }
  if (bars.length < 5) return null;
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1].c;
    const b = bars[i];
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - prev), Math.abs(b.l - prev)));
  }
  const last = tr.slice(-ATR_BARS);
  return last.reduce((a, b) => a + b, 0) / last.length;
}

export function suggestStop(input: {
  long: boolean;
  markUsd: number;
  candles: readonly Candle[];
  liquidations: readonly LiqPoint[];
  /** price at which the mandate locks the day after this order; null if none */
  capUsd: number | null;
}): SuggestedStop {
  const { long, markUsd: mark } = input;
  const dir = long ? -1 : 1;
  const atr = atr15(input.candles);
  const dist = Math.min(MAX_DIST * mark, Math.max(MIN_DIST * mark, atr ? ATR_MULT * atr : 0.01 * mark));
  let price = mark + dir * dist;
  let reason: StopReason = StopReason.Volatility;
  let cluster: SuggestedStop["cluster"] = null;

  // Other traders' liquidations on our side. Price often runs down to such a cluster to
  // trigger it, then turns: a stop just in front of it, or inside it, gets swept. If a big
  // cluster sits around the volatility stop, the stop goes beyond its far edge.
  const sameSide = input.liquidations.filter((p) => p.long === long && (long ? p.liqUsd < mark : p.liqUsd > mark));
  const inRange = sameSide.filter((p) => Math.abs(p.liqUsd - mark) <= 3 * dist);
  const total = inRange.reduce((a, p) => a + p.valueUsd, 0);
  if (total > 0) {
    const step = mark * CLUSTER_STEP;
    const buckets = new Map<number, { valueUsd: number; near: number; far: number }>();
    for (const p of inRange) {
      const k = Math.floor(p.liqUsd / step);
      const b = buckets.get(k) ?? { valueUsd: 0, near: p.liqUsd, far: p.liqUsd };
      b.valueUsd += p.valueUsd;
      b.near = long ? Math.max(b.near, p.liqUsd) : Math.min(b.near, p.liqUsd);
      b.far = long ? Math.min(b.far, p.liqUsd) : Math.max(b.far, p.liqUsd);
      buckets.set(k, b);
    }
    // Neighbouring buckets make one cluster.
    const keys = [...buckets.keys()].sort((a, b) => (long ? b - a : a - b));
    const clusters: { valueUsd: number; near: number; far: number }[] = [];
    let prev: number | null = null;
    for (const k of keys) {
      const b = buckets.get(k)!;
      const c = clusters.at(-1);
      if (c && prev !== null && Math.abs(k - prev) <= 1) {
        c.valueUsd += b.valueUsd;
        c.far = long ? Math.min(c.far, b.far) : Math.max(c.far, b.far);
      } else clusters.push({ ...b });
      prev = k;
    }
    const from = 0.5 * dist;
    const to = 2 * dist;
    const c = clusters.find((x) => {
      const dNear = Math.abs(mark - x.near);
      const dFar = Math.abs(mark - x.far);
      return x.valueUsd >= CLUSTER_SHARE * total && dFar >= from && dNear <= to;
    });
    if (c) {
      const buffer = Math.max(CLUSTER_BUFFER * mark, atr ? 0.25 * atr : 0);
      const beyond = c.far + dir * buffer;
      if (long ? beyond < price : beyond > price) {
        price = beyond;
        reason = StopReason.LiquidationCluster;
        cluster = { liqUsd: c.far, valueUsd: c.valueUsd };
      }
    }
  }

  let clusterBeyondMandate: SuggestedStop["cluster"] = null;
  if (input.capUsd !== null && (long ? price < input.capUsd : price > input.capUsd)) {
    clusterBeyondMandate = cluster;
    price = input.capUsd;
    reason = StopReason.Mandate;
    cluster = null;
  }
  const trailBps = Math.max(10, Math.min(5_000, Math.round((Math.abs(mark - price) / mark) * 10_000)));
  return { priceUsd: price, reason, trailBps, atrUsd: atr, atrMultiple: atr ? Math.abs(mark - price) / atr : null, cluster, clusterBeyondMandate };
}

/** The price at which today's loss reaches the limit after an order, for that market's position. */
export function capAfterOrder(input: {
  /** day base: day start equity + net flows if the day started, else equity (USD) */
  baseUsd: number;
  equityAfterUsd: number;
  maxDailyLossBps: number;
  /** signed base units after the order */
  sizeAfter: number;
  markUsd: number;
}): number | null {
  const { baseUsd, equityAfterUsd, maxDailyLossBps, sizeAfter, markUsd } = input;
  if (!(baseUsd > 0) || sizeAfter === 0) return null;
  const remaining = (baseUsd * maxDailyLossBps) / 10_000 - (baseUsd - equityAfterUsd);
  if (remaining <= 0) return null;
  const p = markUsd - remaining / sizeAfter;
  return p > 0 ? p : null;
}

/** Gap kept between a stop and the price, so it does not fire on the next tick. */
const PRICE_GAP = 0.0005;

/**
 * A stop the trader typed or dragged: past the mandate's limit it is held at the limit,
 * on the wrong side of the price it is held just before the price. Never dropped.
 */
export function clampStop(
  priceUsd: number,
  o: { long: boolean; markUsd: number; capUsd: number | null },
): { priceUsd: number; held: "mandate" | "price" | null } {
  const { long, markUsd: mark, capUsd: cap } = o;
  const edge = mark * (long ? 1 - PRICE_GAP : 1 + PRICE_GAP);
  if (long ? priceUsd > edge : priceUsd < edge) return { priceUsd: edge, held: "price" };
  if (cap !== null && (long ? priceUsd < cap : priceUsd > cap)) return { priceUsd: cap, held: "mandate" };
  return { priceUsd, held: null };
}

/** A take-profit typed or dragged past the price is held just beyond it (the program refuses it otherwise, 6014). */
export function clampTp(priceUsd: number, o: { long: boolean; markUsd: number }): { priceUsd: number; held: "price" | null } {
  const edge = o.markUsd * (o.long ? 1 + PRICE_GAP : 1 - PRICE_GAP);
  if (o.long ? priceUsd < edge : priceUsd > edge) return { priceUsd: edge, held: "price" };
  return { priceUsd, held: null };
}
