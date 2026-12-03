import { describe, expect, test } from "vitest";
import { dayBudget, noiseRate, sizeFromRisk } from "../src/index.ts";

describe("size from the risk: the stop is set by the market, the size by what you accept to lose", () => {
  test("loss at the stop (move + fees both ways) equals the risk", () => {
    // entry 100, stop 98, 0.05 % fee each way: per unit 2 + 0.1 = 2.1 → 50 $ / 2.1
    const s = sizeFromRisk({ riskUsd: 50, entryUsd: 100, stopUsd: 98, feeRate: 0.0005 });
    expect(s.size).toBeCloseTo(50 / 2.1);
    expect(s.notionalUsd).toBeCloseTo((50 / 2.1) * 100);
    expect(s.cappedBy).toBeNull();
  });
  test("capped by the remaining day budget", () => {
    const s = sizeFromRisk({ riskUsd: 50, entryUsd: 100, stopUsd: 98, feeRate: 0, budgetUsd: 20 });
    expect(s.size).toBeCloseTo(10);
    expect(s.cappedBy).toBe("budget");
  });
  test("capped by the mandate's max leverage", () => {
    const s = sizeFromRisk({ riskUsd: 50, entryUsd: 100, stopUsd: 99, feeRate: 0, maxNotionalUsd: 3_000 });
    expect(s.notionalUsd).toBeCloseTo(3_000);
    expect(s.cappedBy).toBe("leverage");
  });
  test("no distance, no size", () => {
    expect(sizeFromRisk({ riskUsd: 50, entryUsd: 100, stopUsd: 100, feeRate: 0 }).size).toBe(0);
  });
});

describe("today's risk budget, with the program's rule", () => {
  test("base × limit − today's loss", () => {
    expect(dayBudget({ baseUsd: 1_000, equityUsd: 990, maxDailyLossBps: 300 })).toBeCloseTo(20);
  });
  test("never below zero", () => {
    expect(dayBudget({ baseUsd: 1_000, equityUsd: 900, maxDailyLossBps: 300 })).toBe(0);
  });
});

describe("how often a stop that close would have been hit by noise (measured, not guessed)", () => {
  // 1 min candles: price oscillates ±1 around 100 every 10 minutes.
  const candles = Array.from({ length: 600 }, (_, i) => {
    const c = 100 + Math.sin((i / 10) * Math.PI * 2);
    return { t: i * 60, o: c, h: c + 0.1, l: c - 0.1, c };
  });
  test("a stop inside the usual swing is hit most of the time", () => {
    // 0.3 % under the price is missed only from the bottom of the swing (sin < −0.8, ~20 % of the time)
    const r = noiseRate(candles, { long: true, distFrac: 0.003, horizonMin: 60 })!;
    expect(r.rate).toBeGreaterThan(0.7);
    expect(r.rate).toBeLessThan(0.9);
    expect(r.hours).toBeCloseTo(10, 0); // 600 one-minute candles
  });
  test("a stop beyond the swing is never hit", () => {
    expect(noiseRate(candles, { long: true, distFrac: 0.05, horizonMin: 60 })!.rate).toBe(0);
  });
  test("too little history: null", () => {
    expect(noiseRate(candles.slice(0, 50), { long: true, distFrac: 0.01, horizonMin: 60 })).toBeNull();
  });
});

describe("R multiples", () => {
  test("take-profit at k R and trailing from 1R, long and short", async () => {
    const { atR, rMultiple } = await import("../src/sizing.ts");
    expect(atR({ entryUsd: 100, stopUsd: 98 }, 2)).toBeCloseTo(104);
    expect(atR({ entryUsd: 100, stopUsd: 102 }, 1.5)).toBeCloseTo(97);
    expect(rMultiple({ entryUsd: 100, stopUsd: 98 }, 103)).toBeCloseTo(1.5);
    expect(rMultiple({ entryUsd: 100, stopUsd: 102 }, 101)).toBeCloseTo(-0.5);
    expect(rMultiple({ entryUsd: 100, stopUsd: 100 }, 101)).toBe(0);
  });
});

describe("open orders", () => {
  test("ticks become dollars, empty prices null", async () => {
    const { openOrders } = await import("../src/views.ts");
    const m = { symbol: "BTC", assetId: 0, baseLotDecimals: 4, tickSize: 100 } as never;
    const [o] = openOrders(
      [{ index: 2, assetId: 0, bid: true, lots: 30n, limitTicks: 95_000n, stopTicks: 93_000n, trailBps: 0, tpTicks: 0n, tpBps: 0, trailAfterR: false, reason: 0, createdAt: 5 }],
      [m],
    );
    expect(o.index).toBe(2);
    expect(o.size).toBeCloseTo(0.003);
    expect(o.limitUsd).toBeCloseTo(95_000);
    expect(o.stopUsd).toBeCloseTo(93_000);
    expect(o.tpUsd).toBeNull();
  });
});
