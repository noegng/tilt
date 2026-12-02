// Phoenix admin/maker instruction payloads used to run the demo network.
// Layouts are checked byte for byte against the Phoenix fixture (test/encode.test.ts).
import { type DemoMarket, Writer, priceToTicks } from "@tilt/client";

export const PHOENIX_DISC = {
  updateOraclePrices: Uint8Array.from([0xa4, 0x00, 0x0e, 0xfa, 0x3a, 0xc6, 0x19, 0x18]),
  updateSplinePrice: Uint8Array.from([0x2d, 0x9b, 0xc8, 0x34, 0x25, 0xd6, 0xbb, 0x8c]),
  placeMultiplePostOnly: Uint8Array.from([0xec, 0xd0, 0xdd, 0xac, 0x8d, 0xe2, 0x81, 0x54]),
} as const;

/** Fixture oracle prices are `value × 10^-3` USD. */
export const ORACLE_PRICE_EXPO = 3;

export type OraclePrice = { symbol: string; priceUsd: number };

export function oracleUpdateData(timestamp: bigint, prices: OraclePrice[]): Uint8Array {
  const w = new Writer().bytes(PHOENIX_DISC.updateOraclePrices).u64(timestamp).u32(prices.length);
  for (const p of prices) {
    const sym = new TextEncoder().encode(p.symbol);
    if (sym.length < 1 || sym.length > 16) throw new Error(`bad symbol ${p.symbol}`);
    const padded = new Uint8Array(16);
    padded.set(sym);
    const value = BigInt(Math.round(p.priceUsd * 10 ** ORACLE_PRICE_EXPO));
    if (value <= 0n) throw new Error("price must be positive");
    w.bytes(padded).u8(1).u64(value).u8(ORACLE_PRICE_EXPO).u64(value).u8(ORACLE_PRICE_EXPO);
  }
  return w.u8(0).done();
}

export function splineUpdateData(midTicks: bigint): Uint8Array {
  return new Writer().bytes(PHOENIX_DISC.updateSplinePrice).u64(midTicks).u8(0).bool(true).done();
}

export type Level = { ticks: bigint; lots: bigint };

export function makerLevelsData(bids: Level[], asks: Level[]): Uint8Array {
  const w = new Writer().bytes(PHOENIX_DISC.placeMultiplePostOnly).u32(bids.length);
  for (const l of bids) w.u64(l.ticks).u64(l.lots).u8(0);
  w.u32(asks.length);
  for (const l of asks) w.u64(l.ticks).u64(l.lots).u8(0);
  return w.u8(0).bool(false).done();
}

/** Half-spreads (bps) and notional per level (USD) of the demo maker ladder. */
export const LADDER: { bps: number; usd: number }[] = [
  { bps: 4, usd: 25_000 },
  { bps: 12, usd: 50_000 },
  { bps: 30, usd: 100_000 },
  { bps: 75, usd: 200_000 },
  { bps: 200, usd: 400_000 },
];

/** A tight two-sided ladder around `priceUsd` (best bid/ask at ±4 bps). */
export function ladder(m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">, priceUsd: number): { bids: Level[]; asks: Level[] } {
  const bids: Level[] = [];
  const asks: Level[] = [];
  const mid = priceToTicks(m, priceUsd);
  for (const { bps, usd } of LADDER) {
    const lots = BigInt(Math.max(1, Math.round((usd / priceUsd) * 10 ** m.baseLotDecimals)));
    let bid = priceToTicks(m, priceUsd * (1 - bps / 10_000));
    let ask = priceToTicks(m, priceUsd * (1 + bps / 10_000));
    if (bid >= mid) bid = mid - 1n;
    if (ask <= mid) ask = mid + 1n;
    const lastBid = bids.at(-1);
    const lastAsk = asks.at(-1);
    if (lastBid && bid >= lastBid.ticks) bid = lastBid.ticks - 1n;
    if (lastAsk && ask <= lastAsk.ticks) ask = lastAsk.ticks + 1n;
    bids.push({ ticks: bid, lots });
    asks.push({ ticks: ask, lots });
  }
  return { bids, asks };
}

/**
 * Oracle timestamps must strictly increase. The fixture starts at 1.9e9; we stay in
 * that range and follow wall-clock time so a restarted service never goes backwards.
 */
export const ORACLE_TS_BASE = 1_900_000_000n;
export const ORACLE_TS_EPOCH = 1_796_000_000n;

export function nextOracleTimestamp(last: bigint, nowUnix: number): bigint {
  const fromClock = ORACLE_TS_BASE + (BigInt(Math.floor(nowUnix)) - ORACLE_TS_EPOCH);
  return fromClock > last ? fromClock : last + 1n;
}
