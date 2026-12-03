import { describe, expect, test } from "vitest";
import { priceToTicks, stopExtras } from "../src/index.ts";

const m = { baseLotDecimals: 4, tickSize: 100 }; // 1 tick = $1
const t = (usd: number) => priceToTicks(m, usd);

describe("take-profit and 1R activation sent with a stop", () => {
  test("long: TP above, activation at entry + R from breakeven", () => {
    const x = stopExtras(m, { long: true, markUsd: 100_000, entryUsd: 100_000, stopUsd: 98_000, triggerTicks: t(98_000), trailBps: 100, tpUsd: 104_000, tpBps: 5_000, trailAfterR: true });
    expect(x).toEqual({ tpTicks: t(104_000), tpBps: 5_000, activateTicks: t(102_000), breakevenTicks: t(100_000) });
  });
  test("short mirrors it", () => {
    const x = stopExtras(m, { long: false, markUsd: 100_000, entryUsd: 100_000, stopUsd: 102_000, triggerTicks: t(102_000), trailBps: 100, tpUsd: 97_000, tpBps: 10_000, trailAfterR: true });
    expect(x).toEqual({ tpTicks: t(97_000), tpBps: 10_000, activateTicks: t(98_000), breakevenTicks: t(100_000) });
  });
  test("what the program would refuse is left out, never the stop", () => {
    // TP already passed, no trail, stop moved past breakeven.
    expect(stopExtras(m, { long: true, markUsd: 105_000, entryUsd: 100_000, stopUsd: 98_000, triggerTicks: t(98_000), trailBps: 100, tpUsd: 104_000, tpBps: 5_000 })).toEqual({ tpTicks: 0n, tpBps: 0, activateTicks: 0n, breakevenTicks: 0n });
    expect(stopExtras(m, { long: true, markUsd: 100_000, entryUsd: 100_000, stopUsd: 98_000, triggerTicks: t(98_000), trailBps: 0, trailAfterR: true }).activateTicks).toBe(0n);
    expect(
      stopExtras(m, { long: true, markUsd: 101_000, entryUsd: 100_000, stopUsd: 100_500, triggerTicks: t(100_500), trailBps: 100, activate: { atUsd: 102_000, breakevenUsd: 100_000 } }).activateTicks,
    ).toBe(0n);
  });
});
