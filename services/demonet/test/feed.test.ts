import { describe, expect, test } from "vitest";
import { PriceHistory, mergeCandles, moveOffset, parseMids } from "../src/feed.ts";

describe("real market feed (Hyperliquid mids)", () => {
  test("keeps our three markets, as numbers", () => {
    expect(parseMids({ SOL: "68.3035", BTC: "53900.5", ETH: "1608.05", DOGE: "0.1" })).toEqual({ SOL: 68.3035, BTC: 53900.5, ETH: 1608.05 });
  });
  test("a missing or broken market means no update at all (the price freezes, never jumps to 0)", () => {
    expect(parseMids({ SOL: "68.3", BTC: "53900" })).toBeNull();
    expect(parseMids({ SOL: "abc", BTC: "1", ETH: "1" })).toBeNull();
    expect(parseMids({ SOL: "0", BTC: "1", ETH: "1" })).toBeNull();
    expect(parseMids(null)).toBeNull();
  });
});

describe("demo moves shift the real price by a bounded factor", () => {
  test("-3% then +1% compound", () => {
    expect(moveOffset(1, -3)).toBeCloseTo(0.97);
    expect(moveOffset(0.97, 1)).toBeCloseTo(0.9797);
  });
  test("bounded to 0.5x .. 1.5x of the real price", () => {
    expect(moveOffset(0.52, -10)).toBe(0.5);
    expect(moveOffset(1.45, 10)).toBe(1.5);
  });
});

describe("price history → 1 min candles", () => {
  test("samples in one minute make one OHLC bar", () => {
    const h = new PriceHistory();
    h.record("SOL", 120_000, 10);
    h.record("SOL", 130_000, 12);
    h.record("SOL", 140_000, 9);
    h.record("SOL", 170_000, 11);
    h.record("SOL", 185_000, 13);
    expect(h.candles("SOL")).toEqual([
      { t: 120, o: 10, h: 12, l: 9, c: 11 },
      { t: 180, o: 13, h: 13, l: 13, c: 13 },
    ]);
  });
  test("keeps a bounded number of samples per market", () => {
    const h = new PriceHistory(3);
    for (let i = 0; i < 5; i++) h.record("SOL", i * 60_000, i);
    expect(h.candles("SOL").map((c) => c.o)).toEqual([2, 3, 4]);
  });
  test("survives a round trip through JSON", () => {
    const h = new PriceHistory();
    h.record("BTC", 60_000, 50_000);
    expect(PriceHistory.from(JSON.parse(JSON.stringify(h.toJSON()))).candles("BTC")).toEqual(h.candles("BTC"));
  });
});

describe("chart = real history before we started recording, then the demo's own prices", () => {
  test("external bars stop where recorded bars start", () => {
    const ext = [0, 60, 120, 180].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1 }));
    const own = [120, 180].map((t) => ({ t, o: 2, h: 2, l: 2, c: 2 }));
    expect(mergeCandles(ext, own).map((c) => [c.t, c.o])).toEqual([
      [0, 1],
      [60, 1],
      [120, 2],
      [180, 2],
    ]);
  });
  test("no recorded bars: the external history alone", () => {
    const ext = [{ t: 0, o: 1, h: 1, l: 1, c: 1 }];
    expect(mergeCandles(ext, [])).toEqual(ext);
  });
});
