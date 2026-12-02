import { describe, expect, it } from "vitest";
import { CROWD, withAmount } from "../src/crowd.ts";

describe("demo crowd (other Phoenix traders, so the liquidation map is not empty)", () => {
  it("covers every market, both sides, and stays under Phoenix's margin (≤ 8x)", () => {
    for (const s of ["SOL", "BTC", "ETH"]) {
      const m = CROWD.filter((c) => c.symbol === s);
      expect(m.some((c) => c.long), s).toBe(true);
      expect(m.some((c) => !c.long), s).toBe(true);
    }
    for (const c of CROWD) {
      expect(c.leverage).toBeGreaterThan(0);
      expect(c.leverage).toBeLessThanOrEqual(8);
      expect(c.collateralUsd).toBeGreaterThanOrEqual(500);
    }
    expect(new Set(CROWD.map((c) => c.seed)).size).toBe(CROWD.length);
  });

  it("rewrites the trailing u64 amount of a fixture instruction", () => {
    const d = Uint8Array.from(Buffer.from("f223c68952e1f2b600a0724e18090000", "hex"));
    const out = withAmount(d, 2_500_000_000n);
    expect(Buffer.from(out.slice(0, 8)).toString("hex")).toBe("f223c68952e1f2b6");
    expect(Buffer.from(out).readBigUInt64LE(8)).toBe(2_500_000_000n);
    expect(Buffer.from(d).readBigUInt64LE(8)).toBe(10_000_000_000_000n); // input untouched
  });
});
