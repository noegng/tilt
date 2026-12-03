// Stops: same bytes as the Rust side (set_stop, crank_stop, the Stops account).
import { readFileSync } from "node:fs";
import { type Instruction, type TransactionSigner, address } from "@solana/kit";
import { describe, expect, test } from "vitest";
import {
  type PhoenixEnv,
  StopReason,
  crankOrderIx,
  crankStopIx,
  decodeOrders,
  decodeStops,
  ordersAddress,
  setOrderIx,
  explainFailure,
  parseTiltEvents,
  setStopIx,
  stopsAddress,
  tiltAccounts,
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
const cranker = { address: address(fixture.actors.find((x: { name: string }) => x.name === "taker0").pubkey) } as unknown as TransactionSigner;

function expectSame(name: string, ix: Instruction) {
  const want = contract.instructions.find((i: { name: string }) => i.name === name);
  expect(ix.programAddress).toBe(want.programId);
  expect(
    (ix.accounts ?? []).map((m) => ({ pubkey: m.address, isSigner: m.role >= 2, isWritable: m.role % 2 === 1 })),
  ).toEqual(want.accounts);
  expect(Buffer.from(ix.data ?? new Uint8Array()).toString("base64")).toBe(want.dataBase64);
}

describe("stops contract (Rust ↔ TS)", () => {
  test("stops PDA", async () => {
    expect(await stopsAddress(owner)).toBe(contract.derived.stops);
    expect((await tiltAccounts(owner, phxMint)).stops).toBe(contract.derived.stops);
  });

  test("set_stop and crank_stop are byte-identical", async () => {
    const t = await tiltAccounts(owner, phxMint);
    const e = contract.stopsAccount.decoded.entry;
    expectSame(
      "set_stop",
      setStopIx(ownerSigner, t, env, market, {
        triggerTicks: BigInt(e.triggerTicks),
        trailBps: e.trailBps,
        reason: StopReason.Volatility,
        tpTicks: BigInt(e.tpTicks),
        tpBps: e.tpBps,
        activateTicks: BigInt(e.activateTicks),
        breakevenTicks: BigInt(e.breakevenTicks),
      }),
    );
    expectSame("crank_stop", crankStopIx(cranker, t, env, market));
  });

  test("stops account decodes", () => {
    const s = decodeStops(Buffer.from(contract.stopsAccount.dataBase64, "base64"));
    const e = contract.stopsAccount.decoded.entry;
    expect(s.bump).toBe(contract.stopsAccount.decoded.bump);
    expect(s.entries).toEqual([
      {
        assetId: e.assetId,
        long: e.long === 1,
        triggerTicks: BigInt(e.triggerTicks),
        trailBps: e.trailBps,
        peakTicks: BigInt(e.peakTicks),
        reason: e.reason,
        tpTicks: BigInt(e.tpTicks),
        tpBps: e.tpBps,
        activateTicks: BigInt(e.activateTicks),
        breakevenTicks: BigInt(e.breakevenTicks),
      },
    ]);
  });

  test("stop logs parse; stop refusals are explained", () => {
    const set = parseTiltEvents([contract.logs.stopSet])[0];
    expect(set.kind).toBe("STOP");
    expect(set.fields.event).toBe("set");
    expect(set.fields.trail_bps).toBe("150");
    expect(parseTiltEvents([contract.logs.stopCrank])[0].fields.event).toBe("kept");
    expect(explainFailure(["Program log: TILT|v1|REFUSED|code=6010|asset_id=2|trigger=1|cap=2"]).title).toMatch(/looser than your mandate/i);
    expect(explainFailure(["Program log: TILT|v1|REFUSED|code=6009|asset_id=2|trigger=1"]).title).toMatch(/wrong side/i);
    expect(explainFailure(["Program log: TILT|v1|REFUSED|code=6014|asset_id=2|tp=1"]).title).toMatch(/take-profit/i);
  });
});

describe("limit orders contract (Rust ↔ TS)", () => {
  const btc = fixture.markets.find((m: { symbol: string }) => m.symbol === "BTC");
  const btcMarket = { orderbook: address(btc.orderbook), spline: address(btc.spline) };

  test("orders PDA", async () => {
    expect(await ordersAddress(owner)).toBe(contract.derived.orders);
    expect((await tiltAccounts(owner, phxMint)).orders).toBe(contract.derived.orders);
  });

  test("set_order and crank_order are byte-identical", async () => {
    const t = await tiltAccounts(owner, phxMint);
    const o = contract.ordersAccount.decoded.entry;
    expectSame(
      "set_order",
      setOrderIx(ownerSigner, t, btcMarket, {
        bid: o.bid === 1,
        lots: BigInt(o.lots),
        limitTicks: BigInt(o.limitTicks),
        stopTicks: BigInt(o.stopTicks),
        trailBps: o.trailBps,
        tpTicks: BigInt(o.tpTicks),
        tpBps: o.tpBps,
        trailAfterR: o.trailAfterR === 1,
        reason: o.reason,
      }),
    );
    expectSame("crank_order", crankOrderIx(cranker, t, env, btcMarket, 0));
  });

  test("orders account decodes (active entries, with their slot)", () => {
    const book = decodeOrders(Buffer.from(contract.ordersAccount.dataBase64, "base64"));
    const o = contract.ordersAccount.decoded.entry;
    expect(book.bump).toBe(contract.ordersAccount.decoded.bump);
    expect(book.entries).toEqual([
      {
        index: 0,
        assetId: o.assetId,
        bid: o.bid === 1,
        lots: BigInt(o.lots),
        limitTicks: BigInt(o.limitTicks),
        stopTicks: BigInt(o.stopTicks),
        trailBps: o.trailBps,
        tpTicks: BigInt(o.tpTicks),
        tpBps: o.tpBps,
        trailAfterR: o.trailAfterR === 1,
        reason: o.reason,
        createdAt: o.createdAt,
      },
    ]);
  });

  test("order logs parse", () => {
    const placed = parseTiltEvents([contract.logs.orderPlaced])[0];
    expect(placed.kind).toBe("ORDER");
    expect(placed.fields.event).toBe("placed");
    expect(parseTiltEvents([contract.logs.orderCrank])[0].fields.event).toBe("waiting");
  });
});
