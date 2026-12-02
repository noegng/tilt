// "Before you click": what Phoenix and Tilt will do with an order, read before signing.
// - Hawkeye ViewOrderQuote: matching against the real book (average price, slippage, fee).
// - Hawkeye ViewFunding: the market's funding rate.
// - Simulation of the real Tilt transaction followed by Hawkeye ViewLiquidationPrice:
//   the program's own verdict (OK, or the refusal and its reason), and when it passes,
//   the official liquidation price of the position after the order.
import {
  type HawkeyeFundingReturn,
  type HawkeyeLiquidationPriceReturn,
  type HawkeyeOrderQuoteReturn,
  buildHawkeyeViewLiquidationPriceIx,
  buildHawkeyeViewOrderQuoteIx,
  decodeHawkeyeReturnData,
  encodeHawkeyeSimulationTransaction,
} from "@ellipsis-labs/rise";
import { AccountRole, type Address, type Instruction, type TransactionSigner, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { type MarketOrder, Writer } from "./codec.ts";
import {
  type FlightBuilder,
  HAWKEYE_PROGRAM_ID,
  PHOENIX_PROGRAM_ID,
  type PhoenixEnv,
  SYSTEM_PROGRAM_ID,
  type TiltAccounts,
  placeMarketOrderIx,
  placeMarketOrderViaFlightIx,
} from "./ixs.ts";
import { type Explained, explainFailure, parseTiltEvents } from "./logs.ts";
import { type DemoMarket, QUOTE_DECIMALS, lotsToBase, ticksToPrice } from "./market.ts";
import type { TiltRpc } from "./views.ts";

const MAX_ACCOUNT_SPACE = 10 * 1024 * 1024;
const usd = (quoteLots: bigint) => Number(quoteLots) / 10 ** QUOTE_DECIMALS;

// ---------- pure parts ----------

export type QuoteSummary = {
  requestedBase: number;
  filledBase: number;
  fullyFilled: boolean;
  avgPriceUsd: number | null;
  notionalUsd: number;
  feeUsd: number;
  /** vs. the reference price (the mark); negative = better than the mark */
  slippageBps: number | null;
  /** Hawkeye's rejection reason, null when the quote was accepted */
  rejected: string | null;
};

type QuoteFields = Pick<
  HawkeyeOrderQuoteReturn,
  "requestedBaseLots" | "filledBaseLots" | "filledQuoteLots" | "feeQuoteLots" | "averagePriceQuoteLotsPerBaseLot" | "slippageBps"
> & { outcome: { code?: number; label: string }; rejectionReason: { code?: number; label: string } };

export function quoteSummary(m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">, q: QuoteFields): QuoteSummary {
  const rejected = q.outcome.label === "accepted" ? null : q.rejectionReason.label;
  return {
    requestedBase: lotsToBase(m, q.requestedBaseLots),
    filledBase: lotsToBase(m, q.filledBaseLots),
    fullyFilled: rejected === null && q.filledBaseLots >= q.requestedBaseLots,
    avgPriceUsd:
      q.averagePriceQuoteLotsPerBaseLot === null
        ? null
        : (Number(q.averagePriceQuoteLotsPerBaseLot) * 10 ** m.baseLotDecimals) / 10 ** QUOTE_DECIMALS,
    notionalUsd: usd(q.filledQuoteLots),
    feeUsd: usd(q.feeQuoteLots),
    slippageBps: q.slippageBps === null ? null : Number(q.slippageBps),
    rejected,
  };
}

export type FundingSummary = { currentPct: number; projected1hPct: number };

/** Hawkeye rates are in micro-bps (1e-6 bp): 1 bp = 0.01 %. */
export function fundingSummary(f: Pick<HawkeyeFundingReturn, "currentFundingRateMicroBps" | "projected1hFundingRateMicroBps">): FundingSummary {
  const pct = (x: bigint) => Number(x) / 1e6 / 100;
  return { currentPct: pct(f.currentFundingRateMicroBps), projected1hPct: pct(f.projected1hFundingRateMicroBps) };
}

/** The packet Phoenix matches for Tilt's market order (same fields, IOC). */
export function iocPacket(o: MarketOrder) {
  return {
    __kind: "ImmediateOrCancel" as const,
    side: o.side,
    priceInTicks: o.priceInTicks ?? null,
    numBaseLots: o.numBaseLots,
    numQuoteLots: o.numQuoteLots ?? null,
    minBaseLotsToFill: o.minBaseLotsToFill ?? 0n,
    minQuoteLotsToFill: o.minQuoteLotsToFill ?? 0n,
    selfTradeBehavior: o.selfTradeBehavior ?? 1,
    matchLimit: o.matchLimit ?? null,
    clientOrderId: o.clientOrderId ?? 0n,
    lastValidSlot: o.lastValidSlot ?? null,
    orderFlags: o.orderFlags ?? 0,
    cancelExisting: false,
  };
}

/** Hawkeye copies market state into the scratch buffer: measured on the demo net,
 *  a 1.19 MB orderbook needs between 2.8 and 3 MB. Three times the book, capped. */
export function scratchSpace(orderbookLen: number): number {
  return Math.min(MAX_ACCOUNT_SPACE, orderbookLen * 3);
}

// ---------- RPC parts ----------

type SimResult = { ok: boolean; logs: string[]; returnData: Uint8Array | null };

async function simulate(rpc: TiltRpc, ix: Instruction, pre: Instruction[], feePayer: Address): Promise<SimResult> {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const tx = encodeHawkeyeSimulationTransaction({
    instruction: ix as never,
    preInstructions: pre as never,
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    feePayer,
    computeUnitLimit: 1_400_000,
  });
  const sim = await rpc
    .simulateTransaction(tx as never, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
    .send();
  const rd = sim.value.returnData;
  return {
    ok: !sim.value.err,
    logs: (sim.value.logs ?? []) as string[],
    returnData: rd ? Uint8Array.from(atob(rd.data[0]), (c) => c.charCodeAt(0)) : null,
  };
}

const spaceCache = new Map<string, number>();

async function accountSpace(rpc: TiltRpc, a: Address): Promise<number> {
  const hit = spaceCache.get(a);
  if (hit) return hit;
  const { value } = await rpc.getAccountInfo(a, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }).send();
  const space = Number((value as { space?: bigint | number } | null)?.space ?? 0);
  if (!space) throw new Error(`account ${a} not found`);
  spaceCache.set(a, space);
  return space;
}

/** System CreateAccount: zero lamports, owned by Hawkeye (Hawkeye closes it after matching). */
function createScratchIx(payer: Address, scratch: Address, space: number): Instruction {
  const data = new Writer()
    .u32(0)
    .u64(0n)
    .u64(BigInt(space))
    .bytes(getAddressEncoder().encode(HAWKEYE_PROGRAM_ID) as Uint8Array)
    .done();
  return {
    programAddress: SYSTEM_PROGRAM_ID,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: scratch, role: AccountRole.WRITABLE_SIGNER },
    ],
    data,
  };
}

const hawkeyeBase = (env: PhoenixEnv, traderAccount: Address) => ({
  phoenixProgramAddress: PHOENIX_PROGRAM_ID,
  globalConfigurationAddress: env.globalConfig,
  globalTraderIndex: env.globalTraderIndex,
  activeTraderBuffer: env.activeTraderBuffer,
  perpAssetMap: env.perpAssetMap,
  traderAccount,
});

/** Hawkeye's quote of the order against the real book (matching only: no margin, no Tilt). */
export async function quoteOrder(
  rpc: TiltRpc,
  env: PhoenixEnv,
  market: DemoMarket,
  traderAccount: Address,
  feePayer: Address,
  order: MarketOrder,
  referencePriceTicks: bigint,
): Promise<QuoteSummary> {
  const scratch = await generateKeyPairSigner();
  const space = scratchSpace(await accountSpace(rpc, market.orderbook));
  const ix = buildHawkeyeViewOrderQuoteIx({
    ...hawkeyeBase(env, traderAccount),
    orderbook: market.orderbook,
    splineCollection: market.spline,
    scratch: scratch.address,
    orderPacket: iocPacket(order),
    referencePriceTicks,
  } as never);
  const sim = await simulate(rpc, ix as never, [createScratchIx(feePayer, scratch.address, space)], feePayer);
  if (!sim.ok || !sim.returnData) throw new Error(`Hawkeye quote failed: ${sim.logs.slice(-2).join(" | ")}`);
  const q = decodeHawkeyeReturnData(sim.returnData);
  if (q.kind !== "view_order_quote") throw new Error(`unexpected Hawkeye return ${q.kind}`);
  return quoteSummary(market, q as HawkeyeOrderQuoteReturn);
}

export type Verdict =
  | { ok: true; levX100: number; lossBps: number; reduced: boolean; liquidationUsd: number | null }
  | { ok: false; why: Explained };

/**
 * Simulate the exact transaction Hugo would sign (Tilt place_market_order), then ask
 * Hawkeye for the liquidation price of the resulting position, in the same simulation.
 * Nothing is sent: the program's verdict and the official post-trade liquidation, before clicking.
 */
export async function previewOrder(
  rpc: TiltRpc,
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: DemoMarket,
  order: MarketOrder,
): Promise<Verdict> {
  const place = placeMarketOrderIx(owner, t, env, market, order);
  const view = buildHawkeyeViewLiquidationPriceIx({ ...hawkeyeBase(env, t.traderAccount), assetId: market.assetId } as never);
  const sim = await simulate(rpc, view as never, [place], owner.address);
  if (!sim.ok) {
    // The view never fails on its own once the order passed: a failure here is the order's.
    return { ok: false, why: explainFailure(sim.logs) };
  }
  const ev = parseTiltEvents(sim.logs).find((e) => e.kind === "OK");
  let liquidationUsd: number | null = null;
  if (sim.returnData) {
    const l = decodeHawkeyeReturnData(sim.returnData) as HawkeyeLiquidationPriceReturn;
    if (l.kind === "view_liquidation_price" && l.liquidationPriceTicks > 0n) liquidationUsd = ticksToPrice(market, l.liquidationPriceTicks);
  }
  return {
    ok: true,
    levX100: Number(ev?.fields.lev_x100 ?? 0),
    lossBps: Number(ev?.fields.loss_bps ?? 0),
    reduced: ev?.fields.reduced === "1",
    liquidationUsd,
  };
}

export type Routed = { ix: Instruction; viaFlight: boolean; reason?: "no-builder" | "deposit-cooldown" };

/**
 * Route an order through Flight (Tilt's builder fee) when possible. Right after a
 * deposit Phoenix blocks Flight's fee transfer (~150 slots): then the order goes
 * straight to Phoenix, without fee, rather than failing.
 */
export async function routeOrder(
  rpc: TiltRpc,
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: DemoMarket,
  order: MarketOrder,
  builder: FlightBuilder | undefined,
): Promise<Routed> {
  const direct = placeMarketOrderIx(owner, t, env, market, order);
  if (!builder) return { ix: direct, viaFlight: false, reason: "no-builder" };
  const flight = await placeMarketOrderViaFlightIx(owner, t, env, market, order, builder);
  const sim = await simulate(rpc, flight, [], owner.address);
  if (!sim.ok && sim.logs.some((l) => l.includes("WithdrawDepositCooldownActive"))) {
    return { ix: direct, viaFlight: false, reason: "deposit-cooldown" };
  }
  return { ix: flight, viaFlight: true };
}
