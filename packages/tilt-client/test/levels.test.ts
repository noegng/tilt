import { describe, expect, test } from "vitest";
import { type AccountSnapshot, type Position, lockPriceUsd } from "../src/index.ts";

const DAY = 600;
const NOW = 6_000; // day 10
const limits = { maxLeverageX100: 500, maxDailyLossBps: 300, loosenDelaySecs: 600, markets: [0] };
const mandate = (dayIndex: number, startUsd: number) =>
  ({ active: limits, pending: limits, dayIndex, dayStartEquity: BigInt(startUsd * 1e6), dayNetFlows: 0n }) as unknown as AccountSnapshot["mandate"];
const snap = (equityUsd: number, m: AccountSnapshot["mandate"]) => ({ mandate: m, equityUsd }) as AccountSnapshot;
const long10 = { size: 10, markUsd: 100 } as Position;

describe("price at which the day locks (loss reaches the mandate's limit)", () => {
  test("long 10 SOL at $100, day started at $1,000, flat so far: 3% = $30 → $97", () => {
    expect(lockPriceUsd(snap(1_000, mandate(10, 1_000)), long10, NOW, DAY)).toBeCloseTo(97);
  });
  test("already down $10: $20 left → $98", () => {
    expect(lockPriceUsd(snap(990, mandate(10, 1_000)), long10, NOW, DAY)).toBeCloseTo(98);
  });
  test("a short locks above the price", () => {
    expect(lockPriceUsd(snap(1_000, mandate(10, 1_000)), { size: -10, markUsd: 100 } as Position, NOW, DAY)).toBeCloseTo(103);
  });
  test("before the day's first order, today's equity is the base", () => {
    expect(lockPriceUsd(snap(1_000, mandate(9, 5_000)), long10, NOW, DAY)).toBeCloseTo(97);
  });
  test("no position, or already locked: no level", () => {
    expect(lockPriceUsd(snap(1_000, mandate(10, 1_000)), null, NOW, DAY)).toBeNull();
    expect(lockPriceUsd(snap(960, mandate(10, 1_000)), long10, NOW, DAY)).toBeNull();
  });
});
