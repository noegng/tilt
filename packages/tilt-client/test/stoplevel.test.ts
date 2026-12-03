import { describe, expect, test } from "vitest";
import { StopReason, atr15, clampStop, suggestStop } from "../src/index.ts";

// 1 min candles: 15 per 15-min bar, each 15-min bar spans exactly `range` dollars around 100.
function candles(bars: number, range: number, mid = 100) {
  const out = [];
  for (let b = 0; b < bars; b++) {
    for (let m = 0; m < 15; m++) {
      const t = b * 900 + m * 60;
      out.push({ t, o: mid, h: m === 0 ? mid + range / 2 : mid, l: m === 1 ? mid - range / 2 : mid, c: mid });
    }
  }
  return out;
}

describe("volatility (15 min ATR from 1 min candles)", () => {
  test("constant range gives that range", () => {
    expect(atr15(candles(20, 2))).toBeCloseTo(2);
  });
  test("too little history: null", () => {
    expect(atr15(candles(3, 2))).toBeNull();
  });
});

describe("suggested stop", () => {
  const base = { markUsd: 100, candles: candles(20, 2), liquidations: [], capUsd: null };

  test("long: 1.5 × ATR below the price, trailing at the same distance", () => {
    const s = suggestStop({ ...base, long: true });
    expect(s.priceUsd).toBeCloseTo(97);
    expect(s.reason).toBe(StopReason.Volatility);
    expect(s.trailBps).toBe(300);
    expect(s.atrMultiple).toBeCloseTo(1.5);
  });

  test("short mirrors it", () => {
    expect(suggestStop({ ...base, long: false }).priceUsd).toBeCloseTo(103);
  });

  test("a cluster right where the volatility stop would sit: the stop goes beyond it (price often sweeps it, then turns)", () => {
    const liquidations = [
      { long: true, valueUsd: 30_000, liqUsd: 97.2 },
      { long: true, valueUsd: 30_000, liqUsd: 96.9 }, // same cluster, far edge
      { long: true, valueUsd: 1_000, liqUsd: 95.5 }, // too small to matter
      { long: false, valueUsd: 90_000, liqUsd: 101 }, // shorts above: irrelevant for a long
    ];
    const s = suggestStop({ ...base, long: true, liquidations });
    expect(s.reason).toBe(StopReason.LiquidationCluster);
    // far edge 96.9, minus max(0.15 % of the price, 0.25 × ATR = 0.5)
    expect(s.priceUsd).toBeCloseTo(96.4);
    expect(s.cluster?.liqUsd).toBeCloseTo(96.9);
  });

  test("short mirrors it: beyond the shorts' liquidations above", () => {
    const s = suggestStop({ ...base, long: false, liquidations: [{ long: false, valueUsd: 50_000, liqUsd: 103.3 }] });
    expect(s.reason).toBe(StopReason.LiquidationCluster);
    expect(s.priceUsd).toBeCloseTo(103.8);
  });

  test("a cluster between the price and the volatility stop: that stop is already beyond it", () => {
    const s = suggestStop({ ...base, long: true, liquidations: [{ long: true, valueUsd: 50_000, liqUsd: 98.2 }] });
    expect(s.reason).toBe(StopReason.Volatility);
    expect(s.priceUsd).toBeCloseTo(97);
  });

  test("a cluster far past the volatility stop (beyond 2 × its distance) is not chased", () => {
    const s = suggestStop({ ...base, long: true, liquidations: [{ long: true, valueUsd: 50_000, liqUsd: 93 }] });
    expect(s.reason).toBe(StopReason.Volatility);
  });

  test("beyond the cluster would break the mandate: held at the mandate's limit, cluster reported", () => {
    const s = suggestStop({ ...base, long: true, capUsd: 96.8, liquidations: [{ long: true, valueUsd: 50_000, liqUsd: 96.9 }] });
    expect(s.reason).toBe(StopReason.Mandate);
    expect(s.priceUsd).toBeCloseTo(96.8);
    expect(s.clusterBeyondMandate?.liqUsd).toBeCloseTo(96.9);
  });

  test("never looser than the mandate: the cap wins", () => {
    const s = suggestStop({ ...base, long: true, capUsd: 98 });
    expect(s.priceUsd).toBeCloseTo(98);
    expect(s.reason).toBe(StopReason.Mandate);
    expect(s.atrMultiple).toBeCloseTo(1); // 2 $ from the price, ATR 2 $: inside the noise
    expect(suggestStop({ ...base, long: false, capUsd: 101.5 }).priceUsd).toBeCloseTo(101.5);
  });

  test("no history: 1 % from the price", () => {
    const s = suggestStop({ ...base, candles: [], long: true });
    expect(s.priceUsd).toBeCloseTo(99);
  });
});

describe("a stop typed or dragged past the limits is held at the limit, never dropped", () => {
  test("long: below the mandate's limit → at the limit", () => {
    expect(clampStop(95, { long: true, markUsd: 100, capUsd: 98 })).toEqual({ priceUsd: 98, held: "mandate" });
  });
  test("long: at or above the price → just under the price", () => {
    const s = clampStop(101, { long: true, markUsd: 100, capUsd: 98 });
    expect(s.held).toBe("price");
    expect(s.priceUsd).toBeLessThan(100);
    expect(s.priceUsd).toBeGreaterThan(99.9);
  });
  test("short mirrors it", () => {
    expect(clampStop(110, { long: false, markUsd: 100, capUsd: 102 })).toEqual({ priceUsd: 102, held: "mandate" });
    expect(clampStop(99, { long: false, markUsd: 100, capUsd: 102 }).held).toBe("price");
  });
  test("inside the range: unchanged; no cap: only the price side is bounded", () => {
    expect(clampStop(99, { long: true, markUsd: 100, capUsd: 98 })).toEqual({ priceUsd: 99, held: null });
    expect(clampStop(50, { long: true, markUsd: 100, capUsd: null })).toEqual({ priceUsd: 50, held: null });
  });
});

describe("a take-profit is moved like a stop, held just beyond the price", () => {
  test("long above, short below; past the price it is held, never dropped", async () => {
    const { clampTp } = await import("../src/index.ts");
    expect(clampTp(105, { long: true, markUsd: 100 })).toEqual({ priceUsd: 105, held: null });
    expect(clampTp(99, { long: true, markUsd: 100 })).toEqual({ priceUsd: 100.05, held: "price" });
    expect(clampTp(95, { long: false, markUsd: 100 })).toEqual({ priceUsd: 95, held: null });
    expect(clampTp(101, { long: false, markUsd: 100 })).toEqual({ priceUsd: 99.95, held: "price" });
  });
});
