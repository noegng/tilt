// Demo-network configuration (served by the ops service at /api/config) and the
// helpers that turn "buy 2 SOL, worst price 151 $" into Phoenix units.
import {
  AccountRole,
  type AccountMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
} from "@solana/kit";
import { type MarketOrder, OrderFlags, Side, Writer } from "./codec.ts";
import { EMBER_PROGRAM_ID, type FlightBuilder, type PhoenixEnv, SPL_TOKEN_PROGRAM_ID } from "./ixs.ts";

/** Phoenix quote lots are USDC atoms (6 decimals). */
export const QUOTE_DECIMALS = 6;

export type DemoMarket = {
  symbol: string;
  assetId: number;
  orderbook: Address;
  spline: Address;
  baseLotDecimals: number;
  tickSize: number;
  takerFeeMicro: number;
};

export type DemoConfig = {
  rpcUrl: string;
  wsUrl: string;
  tiltProgramId: Address;
  /** Length of a Tilt "day" on this network (600 s on the demo build, 86 400 s otherwise). */
  daySecs: number;
  minLoosenDelaySecs: number;
  env: PhoenixEnv;
  mints: { usdc: Address; phoenix: Address };
  ember: { state: Address; vault: Address };
  markets: DemoMarket[];
  /** Tilt's Flight builder (revenue: a builder fee on orders routed through Flight). */
  flightBuilder?: FlightBuilder & { feeBps: number };
};

export function priceToTicks(m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">, priceUsd: number): bigint {
  // quote lots per base lot = price × 10^6 / 10^baseLotDecimals ; ticks = that / tickSize
  const lotsPerBaseLot = priceUsd * 10 ** (QUOTE_DECIMALS - m.baseLotDecimals);
  return BigInt(Math.round(lotsPerBaseLot / m.tickSize));
}

export function ticksToPrice(m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">, ticks: bigint | number): number {
  return (Number(ticks) * m.tickSize) / 10 ** (QUOTE_DECIMALS - m.baseLotDecimals);
}

export function baseToLots(m: Pick<DemoMarket, "baseLotDecimals">, base: number): bigint {
  return BigInt(Math.round(base * 10 ** m.baseLotDecimals));
}

export function lotsToBase(m: Pick<DemoMarket, "baseLotDecimals">, lots: bigint | number): number {
  return Number(lots) / 10 ** m.baseLotDecimals;
}

/**
 * An immediate-or-cancel market order with a worst acceptable price
 * (same encoding as the Rust tests' `order_ix`).
 */
export function marketOrder(
  m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">,
  side: Side,
  lots: bigint,
  worstPriceUsd: number,
  reduceOnly = false,
  clientOrderId = 42n,
): MarketOrder {
  const ticks = priceToTicks(m, worstPriceUsd);
  const common = { numBaseLots: lots, clientOrderId, orderFlags: reduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None };
  if (side === Side.Bid) {
    return { ...common, side, priceInTicks: null, numQuoteLots: (ticks + 1n) * BigInt(m.tickSize) * lots };
  }
  return { ...common, side, priceInTicks: ticks > 0n ? ticks : 1n, numQuoteLots: null };
}

const EMBER_DEPOSIT_DISCRIMINANT = new Uint8Array([0xf2, 0x23, 0xc6, 0x89, 0x52, 0xe1, 0xf2, 0xb6]);

/** Wrap fake USDC into Phoenix collateral (Ember), from the owner's USDC ATA into their Phoenix ATA. */
export function emberDepositIx(
  owner: TransactionSigner,
  cfg: Pick<DemoConfig, "mints" | "ember">,
  ownerUsdc: Address,
  ownerPhoenix: Address,
  amount: bigint,
): Instruction {
  const data = new Writer().bytes(EMBER_DEPOSIT_DISCRIMINANT).u64(amount).done();
  const accounts: AccountMeta[] = [
    { address: owner.address, role: AccountRole.READONLY_SIGNER, signer: owner } as AccountMeta,
    { address: cfg.ember.state, role: AccountRole.READONLY },
    { address: cfg.mints.usdc, role: AccountRole.READONLY },
    { address: cfg.mints.phoenix, role: AccountRole.WRITABLE },
    { address: ownerUsdc, role: AccountRole.WRITABLE },
    { address: ownerPhoenix, role: AccountRole.WRITABLE },
    { address: cfg.ember.vault, role: AccountRole.WRITABLE },
    { address: SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
  ];
  return { programAddress: EMBER_PROGRAM_ID, accounts, data };
}

export const COMPUTE_BUDGET_PROGRAM_ID: Address = address("ComputeBudget111111111111111111111111111111");

export function setComputeUnitLimitIx(units: number): Instruction {
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: new Writer().u8(2).u32(units).done() };
}

export function explorerTxUrl(signature: string, rpcUrl: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
}

export { EMBER_DEPOSIT_DISCRIMINANT };
