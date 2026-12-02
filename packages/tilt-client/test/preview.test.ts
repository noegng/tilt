import { describe, expect, it } from "vitest";
import { Side } from "../src/codec.ts";
import { fundingSummary, iocPacket, quoteSummary, scratchSpace } from "../src/preview.ts";

const SOL = { baseLotDecimals: 2, tickSize: 1 } as const;

describe("before-click preview (pure parts)", () => {
  it("summarises a Hawkeye quote in dollars, observed on the demo net (2 000 lots of SOL)", () => {
    const q = quoteSummary(SOL, {
      requestedBaseLots: 2000n,
      filledBaseLots: 2000n,
      filledQuoteLots: 2_911_160_000n,
      feeQuoteLots: 1_018_906n,
      averagePriceQuoteLotsPerBaseLot: 1_455_580n,
      slippageBps: -296n,
      outcome: { code: 0, label: "accepted" },
      rejectionReason: { code: 0, label: "none" },
    });
    expect(q.filledBase).toBe(20);
    expect(q.fullyFilled).toBe(true);
    expect(q.avgPriceUsd).toBeCloseTo(145.558, 6);
    expect(q.notionalUsd).toBeCloseTo(2911.16, 6);
    expect(q.feeUsd).toBeCloseTo(1.018906, 6);
    expect(q.slippageBps).toBe(-296);
    expect(q.rejected).toBeNull();
  });

  it("reports a rejected or partial quote", () => {
    const q = quoteSummary(SOL, {
      requestedBaseLots: 2000n,
      filledBaseLots: 500n,
      filledQuoteLots: 72_000_000n,
      feeQuoteLots: 0n,
      averagePriceQuoteLotsPerBaseLot: null,
      slippageBps: null,
      outcome: { code: 1, label: "rejected" },
      rejectionReason: { code: 3, label: "noLiquidity" },
    });
    expect(q.fullyFilled).toBe(false);
    expect(q.avgPriceUsd).toBeNull();
    expect(q.rejected).toBe("noLiquidity");
  });

  it("turns micro-bps funding rates into %", () => {
    const f = fundingSummary({ currentFundingRateMicroBps: 12_500_000n, projected1hFundingRateMicroBps: -5_000_000n });
    expect(f.currentPct).toBeCloseTo(0.125, 9);
    expect(f.projected1hPct).toBeCloseTo(-0.05, 9);
  });

  it("builds the IOC packet Phoenix matches, from Tilt's market order", () => {
    const p = iocPacket({ side: Side.Bid, priceInTicks: null, numBaseLots: 10n, numQuoteLots: 1_520_000n });
    expect(p).toMatchObject({ __kind: "ImmediateOrCancel", side: Side.Bid, priceInTicks: null, numBaseLots: 10n, numQuoteLots: 1_520_000n, minBaseLotsToFill: 0n, cancelExisting: false });
  });

  it("sizes the quote scratch buffer from the orderbook (2.8 MB failed, 3 MB passed for a 1.19 MB book)", () => {
    expect(scratchSpace(1_185_216)).toBeGreaterThanOrEqual(3_000_000);
    expect(scratchSpace(1_185_216)).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(scratchSpace(5_000_000)).toBe(10 * 1024 * 1024);
  });
});
