// Unit helpers must agree with the Rust tests and the Phoenix fixture bytes.
import { readFileSync } from "node:fs";
import { type TransactionSigner, address } from "@solana/kit";
import { describe, expect, test } from "vitest";
import {
  Side,
  baseToLots,
  emberDepositIx,
  encodeMarketOrder,
  marketOrder,
  priceToTicks,
  setComputeUnitLimitIx,
  ticksToPrice,
} from "../src/index.ts";

const contract = JSON.parse(readFileSync(new URL("../../../fixtures/tilt-contract.json", import.meta.url), "utf8"));
const fixture = JSON.parse(
  readFileSync(new URL("../../../node_modules/@ellipsis-labs/rise/test-fixtures/default-localnet.json", import.meta.url), "utf8"),
);
const market = (s: string) => {
  const m = fixture.markets.find((x: { symbol: string }) => x.symbol === s);
  return { baseLotDecimals: m.baseLotDecimals, tickSize: m.tickSizeInQuoteLotsPerBaseLot };
};
const fixtureIx = (tx: string, name: string) =>
  [...fixture.setupTransactions, ...fixture.actionTemplates]
    .find((t: { name: string }) => t.name === tx)
    .instructions.find((i: { name: string }) => i.name === name);
const orderArgs = (name: string) =>
  Buffer.from(contract.instructions.find((i: { name: string }) => i.name === name).dataBase64, "base64").subarray(8);

describe("market helpers", () => {
  test("ticks match the fixture's initial marks", () => {
    expect(priceToTicks(market("SOL"), 150)).toBe(150_000n);
    expect(priceToTicks(market("BTC"), 100_000)).toBe(100_000n);
    expect(priceToTicks(market("ETH"), 3_500)).toBe(350_000n);
    expect(ticksToPrice(market("SOL"), 149_500n)).toBe(149.5);
    expect(baseToLots(market("SOL"), 0.2)).toBe(20n);
  });

  test("marketOrder encodes like the Rust order_ix", () => {
    const g = fixture.addresses.globalTraderIndex.length;
    const a = fixture.addresses.activeTraderBuffer.length;
    const bid = marketOrder(market("SOL"), Side.Bid, 20n, 160.0);
    expect(Buffer.from(encodeMarketOrder(bid, g, a))).toEqual(orderArgs("place_market_order_bid"));
    const ask = marketOrder(market("SOL"), Side.Ask, 20n, 140.0, true);
    expect(Buffer.from(encodeMarketOrder(ask, g, a))).toEqual(orderArgs("place_market_order_ask_reduce_only"));
  });

  test("emberDepositIx matches the fixture's Ember deposit", () => {
    const want = fixtureIx("seedTaker0Collateral", "emberDepositTaker0");
    const acc = want.accounts.map((x: { pubkey: string }) => address(x.pubkey));
    const data = Buffer.from(want.dataBase64, "base64");
    const owner = { address: acc[0] } as unknown as TransactionSigner;
    const ix = emberDepositIx(
      owner,
      { ember: { state: acc[1], vault: acc[6] }, mints: { usdc: acc[2], phoenix: acc[3] } },
      acc[4],
      acc[5],
      data.readBigUInt64LE(8),
    );
    expect(ix.programAddress).toBe(want.programId);
    expect(Buffer.from(ix.data ?? [])).toEqual(data);
    expect(
      (ix.accounts ?? []).map((m) => ({ pubkey: m.address, isSigner: m.role >= 2, isWritable: m.role % 2 === 1 })),
    ).toEqual(want.accounts);
  });

  test("compute budget ix", () => {
    expect(Buffer.from(setComputeUnitLimitIx(1_400_000).data ?? []).toString("hex")).toBe("02c05c1500");
  });
});
