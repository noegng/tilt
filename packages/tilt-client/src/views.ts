// Read-only views of Hugo's account through Hawkeye (Phoenix's own risk engine),
// simulated over RPC: the same numbers Tilt reads on-chain when it checks an order.
import {
  type HawkeyeAssetReturn,
  type HawkeyeFundingReturn,
  type HawkeyeLiquidationPriceReturn,
  type HawkeyeMarginReturn,
  type HawkeyeReturnData,
  buildHawkeyeViewFundingIx,
  buildHawkeyeViewLiquidationPriceIx,
  buildHawkeyeViewMarginForAssetIx,
  buildHawkeyeViewMarginIx,
  decodeHawkeyeReturnData,
  encodeHawkeyeSimulationTransaction,
} from "@ellipsis-labs/rise";
import type { Address, Instruction, Rpc, SolanaRpcApi } from "@solana/kit";
import { type Mandate, type OrderEntry, type StopEntry, decodeMandate, decodeOrders, decodeStops } from "./codec.ts";
import { PHOENIX_PROGRAM_ID, type PhoenixEnv, type TiltAccounts } from "./ixs.ts";
import type { DemoConfig, DemoMarket } from "./market.ts";

export type TiltRpc = Rpc<SolanaRpcApi>;

export async function simulateHawkeye(rpc: TiltRpc, ix: Instruction, feePayer: Address): Promise<HawkeyeReturnData> {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const tx = encodeHawkeyeSimulationTransaction({
    instruction: ix as never,
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    feePayer,
  });
  const sim = await rpc
    .simulateTransaction(tx as never, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
    .send();
  if (sim.value.err) throw new Error(`Hawkeye view failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  const rd = sim.value.returnData;
  if (!rd) throw new Error("Hawkeye view returned no data");
  return decodeHawkeyeReturnData(base64ToBytes(rd.data[0]));
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const base = (env: PhoenixEnv, traderAccount: Address) =>
  ({
    phoenixProgramAddress: PHOENIX_PROGRAM_ID,
    globalConfigurationAddress: env.globalConfig,
    globalTraderIndex: env.globalTraderIndex,
    activeTraderBuffer: env.activeTraderBuffer,
    perpAssetMap: env.perpAssetMap,
    traderAccount,
  }) as never;

export async function viewMargin(rpc: TiltRpc, env: PhoenixEnv, traderAccount: Address, feePayer: Address) {
  return (await simulateHawkeye(rpc, buildHawkeyeViewMarginIx(base(env, traderAccount)) as never, feePayer)) as HawkeyeMarginReturn;
}

export async function viewAsset(rpc: TiltRpc, env: PhoenixEnv, traderAccount: Address, assetId: number, feePayer: Address) {
  const ix = buildHawkeyeViewMarginForAssetIx({ ...(base(env, traderAccount) as object), assetId } as never);
  return (await simulateHawkeye(rpc, ix as never, feePayer)) as HawkeyeAssetReturn;
}

export async function viewLiquidation(rpc: TiltRpc, env: PhoenixEnv, traderAccount: Address, assetId: number, feePayer: Address) {
  const ix = buildHawkeyeViewLiquidationPriceIx({ ...(base(env, traderAccount) as object), assetId } as never);
  return (await simulateHawkeye(rpc, ix as never, feePayer)) as HawkeyeLiquidationPriceReturn;
}

export async function viewFunding(rpc: TiltRpc, env: PhoenixEnv, traderAccount: Address, assetId: number, feePayer: Address) {
  const ix = buildHawkeyeViewFundingIx({ ...(base(env, traderAccount) as object), assetId } as never);
  return (await simulateHawkeye(rpc, ix as never, feePayer)) as HawkeyeFundingReturn;
}

export type Position = {
  market: DemoMarket;
  /** signed, in base units (SOL, BTC…) */
  size: number;
  /** USD, absolute */
  valueUsd: number;
  entryUsd: number;
  markUsd: number;
  pnlUsd: number;
  liquidationUsd: number | null;
  /** the Tilt stop protecting this position, if any */
  stop: PositionStop | null;
};

export type PositionStop = {
  triggerUsd: number;
  trailBps: number;
  reason: number;
  peakUsd: number;
  /** take-profit (null = none) and the share of the position it closes, in bps */
  tpUsd: number | null;
  tpBps: number;
  /** trailing starts at this price (null = already trailing or fixed), from breakeven */
  activateUsd: number | null;
  breakevenUsd: number | null;
};

/** A limit order kept by Tilt, in dollars. */
export type OpenOrder = {
  index: number;
  market: DemoMarket;
  long: boolean;
  size: number;
  limitUsd: number;
  stopUsd: number | null;
  trailBps: number;
  tpUsd: number | null;
  tpBps: number;
  trailAfterR: boolean;
  createdAt: number;
};

export async function readOrders(rpc: TiltRpc, orders: Address): Promise<OrderEntry[]> {
  const { value } = await rpc.getAccountInfo(orders, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return [];
  try {
    return decodeOrders(base64ToBytes(value.data[0])).entries;
  } catch {
    return [];
  }
}

const tickUsdOf = (m: DemoMarket) => m.tickSize / 10 ** (6 - m.baseLotDecimals);
const ticksUsd = (m: DemoMarket, t: bigint) => (t === 0n ? null : Number(t) * tickUsdOf(m));

export function openOrders(entries: OrderEntry[], markets: DemoMarket[]): OpenOrder[] {
  const out: OpenOrder[] = [];
  for (const e of entries) {
    const market = markets.find((m) => m.assetId === e.assetId);
    if (!market) continue;
    out.push({
      index: e.index,
      market,
      long: e.bid,
      size: Number(e.lots) / 10 ** market.baseLotDecimals,
      limitUsd: Number(e.limitTicks) * tickUsdOf(market),
      stopUsd: ticksUsd(market, e.stopTicks),
      trailBps: e.trailBps,
      tpUsd: ticksUsd(market, e.tpTicks),
      tpBps: e.tpBps,
      trailAfterR: e.trailAfterR,
      createdAt: e.createdAt,
    });
  }
  return out;
}

export async function readStops(rpc: TiltRpc, stops: Address): Promise<StopEntry[]> {
  const { value } = await rpc.getAccountInfo(stops, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return [];
  try {
    return decodeStops(base64ToBytes(value.data[0])).entries;
  } catch {
    return [];
  }
}

export type AccountSnapshot = {
  mandate: Mandate | null;
  equityUsd: number;
  collateralUsd: number;
  pnlUsd: number;
  /** what Phoenix lets Hugo withdraw right now */
  withdrawableUsd: number;
  notionalUsd: number;
  /** Σ|position value| / equity, ×100 (same rule as the program) */
  leverageX100: number;
  /** today's loss in bps of (equity at the day's first order + net flows); 0 on a new day */
  dayLossBps: number;
  positions: Position[];
  /** limit orders waiting in Tilt */
  orders: OpenOrder[];
  walletUsdc: number;
  walletPhoenix: number;
};

const usd = (quoteLots: bigint) => Number(quoteLots) / 1e6;

/** loss_bps as the program computes it (rules.rs), for display between orders. */
export function dayLossBps(m: Mandate, equityQuoteLots: bigint, nowUnix: number, daySecs: number): number {
  if (m.dayIndex !== Math.floor(nowUnix / daySecs)) return 0;
  const base = m.dayStartEquity + m.dayNetFlows;
  if (base <= 0n) return 10_000;
  const loss = base - equityQuoteLots;
  return loss <= 0n ? 0 : Number((loss * 10_000n) / base);
}

export async function tokenBalance(rpc: TiltRpc, account: Address): Promise<number> {
  const { value } = await rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return 0;
  const d = base64ToBytes(value.data[0]);
  if (d.length < 72) return 0;
  return Number(new DataView(d.buffer).getBigUint64(64, true)) / 1e6;
}

export async function readMandate(rpc: TiltRpc, mandate: Address): Promise<Mandate | null> {
  const { value } = await rpc.getAccountInfo(mandate, { encoding: "base64", commitment: "confirmed" }).send();
  return value ? decodeMandate(base64ToBytes(value.data[0])) : null;
}

/** Everything the "Compte" screen shows, from the chain only. */
export async function readAccount(
  rpc: TiltRpc,
  cfg: DemoConfig,
  t: TiltAccounts,
  ownerUsdc: Address,
  nowUnix = Date.now() / 1000,
): Promise<AccountSnapshot> {
  const [mandate, walletUsdc, walletPhoenix, stopEntries, orderEntries] = await Promise.all([
    readMandate(rpc, t.mandate),
    tokenBalance(rpc, ownerUsdc),
    tokenBalance(rpc, t.ownerToken),
    t.stops ? readStops(rpc, t.stops) : Promise.resolve([] as StopEntry[]),
    t.orders ? readOrders(rpc, t.orders) : Promise.resolve([] as OrderEntry[]),
  ]);
  const empty: AccountSnapshot = {
    mandate,
    equityUsd: 0,
    collateralUsd: 0,
    pnlUsd: 0,
    withdrawableUsd: 0,
    notionalUsd: 0,
    leverageX100: 0,
    dayLossBps: 0,
    positions: [],
    orders: openOrders(orderEntries, cfg.markets),
    walletUsdc,
    walletPhoenix,
  };
  const exists = (await rpc.getAccountInfo(t.traderAccount, { encoding: "base64" }).send()).value;
  if (!exists) return empty;
  const margin = await viewMargin(rpc, cfg.env, t.traderAccount, t.owner);
  const equity = margin.collateralQuoteLots + margin.unrealizedPnlQuoteLots;
  const positions: Position[] = [];
  let notional = 0n;
  for (const id of mandate?.tracked ?? []) {
    const market = cfg.markets.find((x) => x.assetId === id);
    if (!market) continue;
    const a = await viewAsset(rpc, cfg.env, t.traderAccount, id, t.owner);
    if (a.baseLots === 0n) continue;
    const value = a.positionValueQuoteLots < 0n ? -a.positionValueQuoteLots : a.positionValueQuoteLots;
    notional += value;
    const lotsPerBase = 10 ** market.baseLotDecimals;
    const tickUsd = market.tickSize / 10 ** (6 - market.baseLotDecimals);
    let liquidationUsd: number | null = null;
    try {
      const l = await viewLiquidation(rpc, cfg.env, t.traderAccount, id, t.owner);
      if (l.liquidationPriceTicks > 0n) liquidationUsd = Number(l.liquidationPriceTicks) * tickUsd;
    } catch {
      /* no liquidation price (e.g. fully collateralized) */
    }
    positions.push({
      market,
      size: Number(a.baseLots) / lotsPerBase,
      valueUsd: usd(value),
      entryUsd: Number(a.entryPriceQuoteLotsPerBaseLot) / 10 ** (6 - market.baseLotDecimals),
      markUsd: Number(a.markPriceTicks) * tickUsd,
      pnlUsd: usd(a.unrealizedPnlQuoteLots),
      liquidationUsd,
      stop: (() => {
        const e = stopEntries.find((s) => s.assetId === id && s.long === a.baseLots > 0n);
        return e
          ? {
              triggerUsd: Number(e.triggerTicks) * tickUsd,
              trailBps: e.trailBps,
              reason: e.reason,
              peakUsd: Number(e.peakTicks) * tickUsd,
              tpUsd: ticksUsd(market, e.tpTicks),
              tpBps: e.tpBps,
              activateUsd: ticksUsd(market, e.activateTicks),
              breakevenUsd: ticksUsd(market, e.breakevenTicks),
            }
          : null;
      })(),
    });
  }
  return {
    ...empty,
    equityUsd: usd(equity),
    collateralUsd: usd(margin.collateralQuoteLots),
    pnlUsd: usd(margin.unrealizedPnlQuoteLots),
    withdrawableUsd: usd(margin.withdrawableCollateralQuoteLots),
    notionalUsd: usd(notional),
    leverageX100: equity > 0n ? Number((notional * 100n) / equity) : notional > 0n ? 99_999 : 0,
    dayLossBps: mandate ? dayLossBps(mandate, equity, nowUnix, cfg.daySecs) : 0,
    positions,
  };
}

/**
 * The price at which today's loss reaches the mandate's limit, for one open position,
 * with the program's rule: loss = (day start equity + net flows) − equity. Before the
 * day's first order the base is today's equity. Null without a position or if the
 * day is already locked.
 */
export function lockPriceUsd(s: AccountSnapshot, pos: Position | null, nowUnix: number, daySecs: number): number | null {
  const m = s.mandate;
  if (!m || !pos || pos.size === 0 || !(pos.markUsd > 0)) return null;
  const today = Math.floor(nowUnix / daySecs);
  const base = m.dayIndex === today ? Number(m.dayStartEquity + m.dayNetFlows) / 1e6 : s.equityUsd;
  if (!(base > 0)) return null;
  const remaining = (base * m.active.maxDailyLossBps) / 10_000 - (base - s.equityUsd);
  if (remaining <= 0) return null;
  const p = pos.markUsd - remaining / pos.size;
  return p > 0 ? p : null;
}
