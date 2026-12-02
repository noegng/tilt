import { describe, expect, it } from "vitest";
import { liqBuckets } from "../src/liqmap.ts";

describe("liquidation map buckets", () => {
  const mark = 100;
  const pos = [
    { trader: "a", long: true, sizeBase: 10, valueUsd: 1000, liqUsd: 90.5 },
    { trader: "b", long: true, sizeBase: 5, valueUsd: 500, liqUsd: 90.9 },
    { trader: "c", long: false, sizeBase: 3, valueUsd: 300, liqUsd: 112 },
    { trader: "d", long: true, sizeBase: 1, valueUsd: 100, liqUsd: 40 }, // outside ±30 %
    { trader: "e", long: true, sizeBase: 1, valueUsd: 100, liqUsd: 101 }, // long liquidated above the mark: already past
  ];

  it("groups notional by 1 % price steps around the mark, longs below and shorts above", () => {
    const b = liqBuckets(pos, mark, { stepPct: 1, rangePct: 30 });
    expect(b.length).toBe(60);
    const at90 = b.find((x) => x.fromUsd <= 90.5 && 90.5 < x.toUsd)!;
    expect(at90.longUsd).toBe(1500);
    expect(at90.traders).toBe(2);
    const at112 = b.find((x) => x.fromUsd <= 112 && 112 < x.toUsd)!;
    expect(at112.shortUsd).toBe(300);
    expect(b.reduce((s, x) => s + x.longUsd + x.shortUsd, 0)).toBe(1800);
  });

  it("is empty-safe", () => {
    expect(liqBuckets([], 0, { stepPct: 1, rangePct: 30 })).toEqual([]);
  });
});
