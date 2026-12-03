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
  });

  test("short mirrors it", () => {
    expect(suggestStop({ ...base, long: false }).priceUsd).toBeCloseTo(103);
  });

  test("just before a cluster of other traders' liquidations, if it sits between the price and the volatility stop", () => {
    const liquidations = [
      { long: true, valueUsd: 50_000, liqUsd: 98.2 },
      { long: true, valueUsd: 1_000, liqUsd: 97.5 },
      { long: false, valueUsd: 90_000, liqUsd: 101 }, // shorts above: irrelevant for a long
    ];
    const s = suggestStop({ ...base, long: true, liquidations });
    expect(s.reason).toBe(StopReason.LiquidationCluster);
    expect(s.priceUsd).toBeGreaterThan(98.25);
    expect(s.priceUsd).toBeLessThan(98.5);
  });

  test("a cluster right at the price is ignored (the stop would be noise)", () => {
    const s = suggestStop({ ...base, long: true, liquidations: [{ long: true, valueUsd: 50_000, liqUsd: 99.8 }] });
    expect(s.reason).toBe(StopReason.Volatility);
  });

  test("never looser than the mandate: the cap wins", () => {
    const s = suggestStop({ ...base, long: true, capUsd: 98 });
    expect(s.priceUsd).toBeCloseTo(98);
    expect(s.reason).toBe(StopReason.Mandate);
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
