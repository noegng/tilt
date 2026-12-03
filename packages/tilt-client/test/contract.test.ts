// The TypeScript client must reproduce the Rust contract byte for byte.
import { readFileSync } from "node:fs";
import { type Instruction, type TransactionSigner, address } from "@solana/kit";
import { describe, expect, test } from "vitest";
import {
  type PhoenixEnv,
  OrderFlags,
  Side,
  TILT_PROGRAM_ID,
  decodeMandate,
  depositIx,
  explainFailure,
  initMandateIx,
  parseTiltEvents,
  placeMarketOrderIx,
  placeMarketOrderViaFlightIx,
  tiltAccounts,
  updateLimitsIx,
  withdrawIx,
} from "../src/index.ts";

const contract = JSON.parse(readFileSync(new URL("../../../fixtures/tilt-contract.json", import.meta.url), "utf8"));
const fixture = JSON.parse(
  readFileSync(new URL("../../../node_modules/@ellipsis-labs/rise/test-fixtures/default-localnet.json", import.meta.url), "utf8"),
);
const a = fixture.addresses;
const env: PhoenixEnv = {
  globalConfig: address(a.globalConfig),
  logAuthority: address(a.logAuthority),
  perpAssetMap: address(a.perpAssetMap),
  globalVault: address(a.globalVault),
  withdrawQueue: address(a.withdrawQueue),
  globalTraderIndex: a.globalTraderIndex.map((x: string) => address(x)),
  activeTraderBuffer: a.activeTraderBuffer.map((x: string) => address(x)),
};
const owner = address(contract.owner);
const ownerSigner = { address: owner } as unknown as TransactionSigner;
const phxMint = address(fixture.mints.find((m: { name: string }) => m.name === "phoenixCollateral").pubkey);
const sol = fixture.markets.find((m: { symbol: string }) => m.symbol === "SOL");
const market = { orderbook: address(sol.orderbook), spline: address(sol.spline) };
const { SOL, BTC } = contract.assetIds;

function expectSame(name: string, ix: Instruction) {
  const want = contract.instructions.find((i: { name: string }) => i.name === name);
  expect(ix.programAddress).toBe(want.programId);
  expect(
    (ix.accounts ?? []).map((m) => ({ pubkey: m.address, isSigner: m.role >= 2, isWritable: m.role % 2 === 1 })),
  ).toEqual(want.accounts);
  expect(Buffer.from(ix.data ?? new Uint8Array()).toString("base64")).toBe(want.dataBase64);
}

/** Read back the order args the Rust test encoded, to re-encode them in TS. */
function orderFromFixture(name: string) {
  const data = Buffer.from(contract.instructions.find((i: { name: string }) => i.name === name).dataBase64, "base64");
  let o = 8;
  const u8 = () => data[o++];
  const u64 = () => {
    const v = data.readBigUInt64LE(o);
    o += 8;
    return v;
  };
  const opt = () => (u8() ? u64() : null);
  const side = u8();
  const priceInTicks = opt();
  const numBaseLots = u64();
  const numQuoteLots = opt();
  return { side, priceInTicks, numBaseLots, numQuoteLots };
}

describe("Tilt contract (Rust ↔ TS)", () => {
  test("an order routed through Flight carries the 5 builder accounts", async () => {
    const t = await tiltAccounts(owner, phxMint);
    const o = orderFromFixture("place_market_order_bid_via_flight");
    const builder = { authority: address(contract.flightBuilder.authority), traderAccount: address(contract.flightBuilder.traderAccount) };
    const ix = await placeMarketOrderViaFlightIx(ownerSigner, t, env, market, { ...o, side: Side.Bid, clientOrderId: 42n }, builder);
    expectSame("place_market_order_bid_via_flight", ix);
  });

  test("program id and derived addresses", async () => {
    expect(TILT_PROGRAM_ID).toBe(contract.programId);
    const t = await tiltAccounts(owner, phxMint);
    expect(t.guard).toBe(contract.derived.guard);
    expect(t.mandate).toBe(contract.derived.mandate);
    expect(t.traderAccount).toBe(contract.derived.traderAccount);
    expect(t.guardToken).toBe(contract.derived.guardToken);
  });

  test("instructions are byte-identical", async () => {
    const t = await tiltAccounts(owner, phxMint);
    const limits = {
      maxLeverageX100: 500,
      maxDailyLossBps: 300,
      loosenDelaySecs: 86_400,
      markets: [SOL, BTC],
      cooldown: { losses: 2, windowSecs: 1_800, secs: 900 },
    };
    expectSame("init_mandate", initMandateIx(ownerSigner, t, limits));
    expectSame(
      "update_limits",
      updateLimitsIx(ownerSigner, t, { maxLeverageX100: 1_000, maxDailyLossBps: 200, loosenDelaySecs: 86_400, markets: [SOL] }),
    );
    expectSame("deposit", depositIx(ownerSigner, t, env, 25_000_000n));
    expectSame("withdraw", withdrawIx(ownerSigner, t, env, 10_000_000n));
    const bid = orderFromFixture("place_market_order_bid");
    expect(bid.side).toBe(Side.Bid);
    expectSame(
      "place_market_order_bid",
      placeMarketOrderIx(ownerSigner, t, env, market, { ...bid, side: Side.Bid, clientOrderId: 42n }),
    );
    const ask = orderFromFixture("place_market_order_ask_reduce_only");
    expect(ask.side).toBe(Side.Ask);
    expectSame(
      "place_market_order_ask_reduce_only",
      placeMarketOrderIx(ownerSigner, t, env, market, {
        ...ask,
        side: Side.Ask,
        clientOrderId: 42n,
        orderFlags: OrderFlags.ReduceOnly,
      }),
    );
  });

  test("mandate account decodes", () => {
    const m = decodeMandate(Buffer.from(contract.mandateAccount.dataBase64, "base64"));
    const d = contract.mandateAccount.decoded;
    expect(m.guardBump).toBe(d.guardBump);
    expect(m.mandateBump).toBe(d.mandateBump);
    expect(m.active.maxLeverageX100).toBe(d.activeMaxLeverageX100);
    expect(m.active.maxDailyLossBps).toBe(d.activeMaxDailyLossBps);
    expect(m.active.loosenDelaySecs).toBe(d.activeLoosenDelaySecs);
    expect(m.active.markets).toEqual(d.activeMarkets);
    expect(m.tracked).toEqual(d.tracked);
    expect(m.pendingEffectiveAt).toBe(d.pendingEffectiveAt);
    expect(m.dayIndex).toBe(d.dayIndex);
    expect(m.dayStartEquity).toBe(BigInt(d.dayStartEquity));
    expect(m.dayNetFlows).toBe(BigInt(d.dayNetFlows));
    expect(m.createdAt).toBe(d.createdAt);
    expect(m.active.cooldown).toEqual({ losses: d.activeCooldownLosses, windowSecs: d.activeCooldownWindowSecs, secs: d.activeCooldownSecs });
    expect(m.lossTimes).toEqual(d.lossTimes);
    expect(m.cooldownUntil).toBe(d.cooldownUntil);
    expect(Buffer.from(m.owner)).toEqual(Buffer.from(Buffer.from(contract.mandateAccount.dataBase64, "base64").subarray(11, 43)));
  });

  test("logs parse and explain in English", () => {
    const ok = parseTiltEvents([contract.logs.ok])[0];
    expect(ok.kind).toBe("OK");
    expect(Number(ok.fields.limit_lev_x100)).toBe(500);
    const e = explainFailure([contract.logs.refused]);
    expect(e.by).toBe("tilt");
    expect(e.code).toBe(6001);
    expect(e.title).toMatch(/^Leverage \d+\.\dx > 5\.0x allowed$/);
    const loss = explainFailure(["Program log: TILT|v1|REFUSED|code=6002|loss_bps=310|limit_bps=300|reopen=1765238400"]);
    expect(loss.title).toBe("Today's loss 3.10% ≥ 3.00%");
    expect(loss.detail).toContain("00:00 UTC");
    const cool = explainFailure(["Program log: TILT|v1|REFUSED|code=6013|until=1765238400"]);
    expect(cool.code).toBe(6013);
    expect(cool.title).toBe("Cooling off after losing trades");
    expect(cool.detail).toContain("UTC");
    const phx = explainFailure(["Program log: MarginInsufficient: Insufficient margin"]);
    expect(phx.by).toBe("phoenix");
  });
});

describe("direct Phoenix order (the bypass the demo shows)", () => {
  test("is a Phoenix IOC market order signed by the owner on the guard's account", async () => {
    const { directPhoenixOrderIx, marketOrder, PHOENIX_PROGRAM_ID } = await import("../src/index.ts");
    const t = await tiltAccounts(owner, phxMint);
    const m = { baseLotDecimals: 2, tickSize: 10 };
    const o = marketOrder(m, Side.Bid, 20n, 160.0);
    const ix = directPhoenixOrderIx(ownerSigner, t, env, market, o);
    expect(ix.programAddress).toBe(PHOENIX_PROGRAM_ID);
    const tiltArgs = Buffer.from(contract.instructions.find((i: { name: string }) => i.name === "place_market_order_bid").dataBase64, "base64");
    const data = Buffer.from(ix.data ?? []);
    expect(data.subarray(0, 8)).toEqual(tiltArgs.subarray(0, 8)); // same sha256("global:place_market_order")
    expect(data[8]).toBe(2);
    expect(data.subarray(9)).toEqual(tiltArgs.subarray(8, -2));
    const accts = ix.accounts ?? [];
    expect(accts[3].address).toBe(owner);
    expect(accts[4].address).toBe(t.traderAccount);
  });
});
