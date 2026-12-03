import { describe, expect, test } from "vitest";
import { tradeStats } from "../src/index.ts";

const L = (s: string) => `Program log: TILT|v1|${s}`;

describe("trading stats from the mandate's own transactions (on-chain logs)", () => {
  test("realized PnL from closes, stop hits and take-profits; refusals by reason", () => {
    const s = tradeStats([
      [L("OK|lev_x100=300|loss_bps=0|reduced=0|asset_id=2|realized=0|cooldown_until=0")],
      [L("OK|lev_x100=100|loss_bps=0|reduced=1|asset_id=2|realized=12500000|cooldown_until=0")],
      [L("STOP|event=hit|asset_id=0|realized=-4000000|cooldown_until=0")],
      [L("STOP|event=tp|asset_id=0|realized=6000000|cooldown_until=0")],
      [L("OK|reduced=1|asset_id=0|realized=-2000000|cooldown_until=1700000900")],
      [L("REFUSED|code=6001|lev_x100=2000|limit_x100=500")],
      [L("REFUSED|code=6002|loss_bps=310")],
      [L("REFUSED|code=6013|until=1700000900")],
      [L("ORDER|event=refused|index=0|asset_id=0"), L("REFUSED|code=6002|asset_id=0")],
      [L("ORDER|event=filled|index=1|asset_id=0|filled_lots=3|realized=0|cooldown_until=0")],
      [L("STOP|event=trail|asset_id=0|trigger=1")],
    ]);
    expect(s.closes).toBe(4);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(2);
    expect(s.realizedUsd).toBeCloseTo(12.5);
    expect(s.avgWinUsd).toBeCloseTo(9.25);
    expect(s.avgLossUsd).toBeCloseTo(-3);
    expect(s.stopHits).toBe(1);
    expect(s.takeProfits).toBe(1);
    expect(s.limitFills).toBe(1);
    expect(s.cooldowns).toBe(1);
    expect(s.refused).toEqual({ leverage: 1, dayLocked: 2, coolingOff: 1, other: 0 });
  });
  test("nothing yet", () => {
    const s = tradeStats([]);
    expect(s.closes).toBe(0);
    expect(s.avgWinUsd).toBeNull();
  });
});
