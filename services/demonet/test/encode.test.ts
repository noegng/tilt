import fixture from "@ellipsis-labs/rise/test-fixtures/default-localnet.json" with { type: "json" };
import { describe, expect, test } from "vitest";
import {
  PHOENIX_DISC,
  ladder,
  makerLevelsData,
  nextOracleTimestamp,
  oracleUpdateData,
  splineUpdateData,
} from "../src/encode.ts";

type Fx = { name: string; instructions: { name: string; dataBase64: string }[] };
const all = [...fixture.setupTransactions, ...fixture.actionTemplates] as Fx[];
const data = (tx: string, ix: string) =>
  Buffer.from(all.find((t) => t.name === tx)!.instructions.find((i) => i.name === ix)!.dataBase64, "base64");
const sol = { baseLotDecimals: 2, tickSize: 10 };

describe("Phoenix payloads match the fixture bytes", () => {
  test("oracle update (BTC, ETH, SOL at the fixture's first timestamp)", () => {
    const want = data("oracleSetPrices", "updateOraclePrices");
    const ts = want.readBigUInt64LE(8);
    const got = oracleUpdateData(ts, [
      { symbol: "BTC", priceUsd: 100_000 },
      { symbol: "ETH", priceUsd: 3_500 },
      { symbol: "SOL", priceUsd: 150 },
    ]);
    expect(Buffer.from(got)).toEqual(want);
  });

  test("spline mid price", () => {
    expect(Buffer.from(splineUpdateData(150_000n))).toEqual(data("splineUpdatePrices", "updateSOLSplinePrice"));
  });

  test("maker levels", () => {
    const got = makerLevelsData(
      [
        { ticks: 149_500n, lots: 4_000n },
        { ticks: 149_000n, lots: 5_000n },
      ],
      [
        { ticks: 150_500n, lots: 4_000n },
        { ticks: 151_000n, lots: 5_000n },
      ],
    );
    expect(Buffer.from(got)).toEqual(data("orderbookPlaceLevels", "placeSOLMakerLevels"));
    expect(Buffer.from(PHOENIX_DISC.placeMultiplePostOnly)).toEqual(data("orderbookPlaceLevels", "placeSOLMakerLevels").subarray(0, 8));
  });
});

describe("demo maker ladder", () => {
  test("is tight, ordered and never crosses the mid", () => {
    const { bids, asks } = ladder(sol, 150);
    expect(bids[0].ticks).toBe(149_940n); // 150 × (1 − 4 bps)
    expect(asks[0].ticks).toBe(150_060n);
    for (let i = 1; i < bids.length; i++) {
      expect(bids[i].ticks).toBeLessThan(bids[i - 1].ticks);
      expect(asks[i].ticks).toBeGreaterThan(asks[i - 1].ticks);
    }
    expect(bids[0].lots).toBe(16_667n); // 25 000 $ / 150 $ = 166.67 SOL
  });
});

describe("oracle timestamps", () => {
  test("follow the clock and never go backwards", () => {
    const t1 = nextOracleTimestamp(0n, 1_796_000_100);
    expect(t1).toBe(1_900_000_100n);
    expect(nextOracleTimestamp(t1, 1_796_000_100)).toBe(t1 + 1n);
    expect(nextOracleTimestamp(1_900_000_005n, 1_796_000_000)).toBe(1_900_000_006n);
  });
});
