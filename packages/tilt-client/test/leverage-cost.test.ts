import { describe, expect, test } from "vitest";
import { leverageAfter, notionalForMultiple, observedCostRate } from "../src/index.ts";

// The program checks leverage on the equity AFTER the fill (fees + crossing the book are already lost).
describe("leverage is measured after the fill's costs", () => {
  test("a 10x order sized on pre-trade equity overshoots 10x", () => {
    // equity 1000, 0.4 % of notional lost on the fill: 10 000 / (1000 − 40) ≈ 10.42x
    expect(leverageAfter({ notionalAfterUsd: 10_000, equityUsd: 1_000, orderNotionalUsd: 10_000, costRate: 0.004 })).toBeCloseTo(10.4167, 3);
  });
  test("notionalForMultiple lands at the chosen multiple once costs are paid", () => {
    const n = notionalForMultiple({ multiple: 10, equityUsd: 1_000, costRate: 0.004 });
    const lev = leverageAfter({ notionalAfterUsd: n, equityUsd: 1_000, orderNotionalUsd: n, costRate: 0.004 });
    expect(lev).toBeLessThanOrEqual(10);
    expect(lev).toBeGreaterThan(9.95);
  });
  test("no cost: the plain multiple, a hair under", () => {
    const n = notionalForMultiple({ multiple: 3, equityUsd: 1_000, costRate: 0 });
    expect(n).toBeLessThanOrEqual(3_000);
    expect(n).toBeGreaterThan(2_990);
  });
  test("cost rate read back from the program's simulated leverage", () => {
    // projected notional 10 000 on equity 1000; the program says 10.4167x → equity after 960 → 40 $ on 10 000
    const c = observedCostRate({ notionalAfterUsd: 10_000, equityUsd: 1_000, orderNotionalUsd: 10_000, programLevX100: 1041.67 });
    expect(c).toBeCloseTo(0.004, 5);
  });
  test("an implausible reading is ignored", () => {
    expect(observedCostRate({ notionalAfterUsd: 10_000, equityUsd: 1_000, orderNotionalUsd: 10_000, programLevX100: 0 })).toBeNull();
    expect(observedCostRate({ notionalAfterUsd: 10_000, equityUsd: 1_000, orderNotionalUsd: 0, programLevX100: 1100 })).toBeNull();
  });
});
